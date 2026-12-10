import { sha256Hex } from './hash.js';
import { postJson } from './api.js';

export const CHUNK_SIZE = 5 * 1024 * 1024; // 5 MiB
export const MAX_CHUNKS = 2000; // must match the Master's limit

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (ms <= 0) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error('aborted'));
      },
      { once: true }
    );
  });

// fetch() hides the real network error in err.cause (sometimes an AggregateError with one error
// per address tried). Turn it into something short and useful, e.g. "ECONNREFUSED".
export function describeFetchError(err) {
  const cause = err?.cause;
  if (cause?.code) return cause.code;
  if (Array.isArray(cause?.errors) && cause.errors.length > 0) {
    return [...new Set(cause.errors.map((e) => e.code || e.message))].join(' / ');
  }
  return cause?.message || err?.message || String(err);
}

export class UploadError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'UploadError';
    Object.assign(this, details);
  }
}

// Upload one file. Works in Node and in the browser: it only needs fetch and Web Crypto.
//
//   source         { name, size, read(offset, length) -> Uint8Array }   see node.js / browser.js
//   streams        how many chunks upload at the same time (all replicas of a chunk go in parallel)
//   chunkDelayMs   "slow motion": wait this long before each chunk, so you have time to
//                  stop a node in the middle of an upload
//   maxAttempts    tries per copy for network errors and 5xx, waiting retryDelayMs, 2x, ... between them
//   onEvent(e)     called for every step, so a UI can draw the upload live (event list below)
//   signal         an AbortSignal to cancel
//
// Events, in order:
//   { type: 'hashing', done, total }
//   { type: 'planned', fileId, replicas, writeQuorum, chunks: [{ index, size, hash, nodes }] }
//   { type: 'replica-start',  index, node }
//   { type: 'replica-stored', index, node, alreadyExisted }
//   { type: 'replica-failed', index, node, error }
//   { type: 'chunk-done', index, confirmed: [nodes], failed: [nodes], done, total }
//   { type: 'completing' }
//   { type: 'complete', fileId, underReplicatedChunks, chunks }     or
//   { type: 'complete-rejected', status, error, failedChunks }
//
// Resolves with a summary object. Throws UploadError when the upload cannot finish.
export async function uploadFile({
  masterUrl,
  source,
  streams = 4,
  chunkSize = CHUNK_SIZE,
  chunkDelayMs = 0,
  maxAttempts = 3,
  retryDelayMs = 300,
  onEvent = () => {},
  signal,
}) {
  const emit = (e) => {
    try {
      onEvent(e);
    } catch {
      // a broken listener must not break the upload
    }
  };
  const now = () => Date.now();

  if (!Number.isInteger(streams) || streams < 1 || streams > 32) {
    throw new UploadError('streams must be a whole number between 1 and 32');
  }
  if (source.size === 0) throw new UploadError('file is empty');
  const totalChunks = Math.ceil(source.size / chunkSize);
  if (totalChunks > MAX_CHUNKS) {
    throw new UploadError(`file is too large (max ${MAX_CHUNKS} chunks of ${chunkSize} bytes)`);
  }

  const sizeOf = (i) => Math.min(chunkSize, source.size - i * chunkSize);
  const readChunk = async (i) => {
    const data = await source.read(i * chunkSize, sizeOf(i));
    if (data.length !== sizeOf(i)) {
      throw new UploadError(`short read in chunk ${i}: got ${data.length} of ${sizeOf(i)} bytes`);
    }
    return data;
  };

  // ----- 1) hash every chunk (one chunk in memory at a time) -----
  let t = now();
  const chunks = [];
  for (let i = 0; i < totalChunks; i++) {
    signal?.throwIfAborted();
    chunks.push({ index: i, hash: await sha256Hex(await readChunk(i)), size: sizeOf(i) });
    emit({ type: 'hashing', done: i + 1, total: totalChunks });
  }
  const hashSeconds = (now() - t) / 1000;

  // ----- 2) ask the Master where each chunk goes -----
  t = now();
  const init = await postJson(
    `${masterUrl}/api/files/upload-init`,
    { filename: source.name, chunks },
    signal
  );
  if (!init.ok) {
    throw new UploadError(`upload-init failed: ${init.body.error || `HTTP ${init.status}`}`, {
      stage: 'upload-init',
      status: init.status,
      body: init.body,
    });
  }
  const plan = init.body;
  const initSeconds = (now() - t) / 1000;
  for (let i = 0; i < totalChunks; i++) {
    if (plan.chunks[i]?.hash !== chunks[i].hash) {
      throw new UploadError(`Master returned a different plan for chunk ${i}`, { stage: 'upload-init' });
    }
  }
  emit({
    type: 'planned',
    fileId: plan.fileId,
    replicas: plan.replicas,
    writeQuorum: plan.writeQuorum,
    chunks: plan.chunks.map((c) => ({
      index: c.index,
      size: c.size,
      hash: c.hash,
      nodes: c.targets.map((x) => x.node),
    })),
  });

  // ----- 3) send the bytes straight to the nodes, with a bounded pool of workers -----
  t = now();
  const confirmations = new Array(totalChunks);
  const failureReasons = new Map(); // "node-1: ECONNREFUSED" -> how many times
  let nextIndex = 0;
  let done = 0;
  let bytesSent = 0;
  let failedTargets = 0;

  // One chunk to one node. Network errors and 5xx are retried after a short, growing pause
  // (a node that is down stays down, but a brief hiccup clears); 4xx will not get better.
  async function putReplica(index, target, data) {
    emit({ type: 'replica-start', index, node: target.node });
    let lastError = 'unknown error';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) await sleep(retryDelayMs * (attempt - 1), signal);
      try {
        const res = await fetch(target.url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${target.ticket}`, 'Content-Type': 'application/octet-stream' },
          body: data,
          signal,
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok && body.receipt) {
          bytesSent += data.length;
          emit({ type: 'replica-stored', index, node: target.node, alreadyExisted: !!body.alreadyExisted });
          return { ok: true, node: target.node, receipt: body.receipt };
        }
        lastError = body.error ? `HTTP ${res.status} ${body.error}` : `HTTP ${res.status}`;
        if (res.status < 500) break;
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = describeFetchError(err); // ECONNREFUSED when the node is down
      }
    }
    emit({ type: 'replica-failed', index, node: target.node, error: lastError, attempts: maxAttempts });
    return { ok: false, node: target.node, error: lastError };
  }

  async function uploadChunk(i) {
    await sleep(chunkDelayMs, signal);
    const planned = plan.chunks[i];
    const data = await readChunk(i);
    const results = await Promise.all(planned.targets.map((target) => putReplica(i, target, data)));

    for (const r of results) {
      if (r.ok) continue;
      failedTargets++;
      const key = `${r.node}: ${r.error}`;
      failureReasons.set(key, (failureReasons.get(key) || 0) + 1);
    }
    const ok = results.filter((r) => r.ok);
    confirmations[i] = ok.map(({ node, receipt }) => ({ node, receipt }));
    done++;
    emit({
      type: 'chunk-done',
      index: i,
      confirmed: ok.map((r) => r.node),
      failed: results.filter((r) => !r.ok).map((r) => r.node),
      done,
      total: totalChunks,
    });
  }

  async function worker() {
    while (true) {
      const i = nextIndex++; // safe: JavaScript runs one piece of code at a time
      if (i >= totalChunks) return;
      await uploadChunk(i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(streams, totalChunks) }, worker));
  const uploadSeconds = (now() - t) / 1000;

  // ----- 4) hand the receipts to the Master -----
  emit({ type: 'completing' });
  t = now();
  const complete = await postJson(
    `${masterUrl}/api/files/${plan.fileId}/complete`,
    { chunks: confirmations.map((conf, index) => ({ index, confirmations: conf })) },
    signal
  );
  const completeSeconds = (now() - t) / 1000;

  if (complete.ok) {
    emit({
      type: 'complete',
      fileId: plan.fileId,
      underReplicatedChunks: complete.body.underReplicatedChunks,
      chunks: complete.body.chunks,
    });
  } else {
    emit({
      type: 'complete-rejected',
      status: complete.status,
      error: complete.body.error,
      failedChunks: complete.body.failedChunks ?? [],
    });
  }

  const MIB = 1024 * 1024;
  const summary = {
    fileId: plan.fileId,
    file: source.name,
    fileMiB: Number((source.size / MIB).toFixed(2)),
    chunks: totalChunks,
    streams,
    replicas: plan.replicas,
    writeQuorum: plan.writeQuorum,
    hashSeconds: Number(hashSeconds.toFixed(3)),
    initSeconds: Number(initSeconds.toFixed(3)),
    uploadSeconds: Number(uploadSeconds.toFixed(3)),
    completeSeconds: Number(completeSeconds.toFixed(3)),
    uploadMiBps: Number((source.size / MIB / Math.max(uploadSeconds, 0.001)).toFixed(2)),
    sentMiB: Number((bytesSent / MIB).toFixed(3)),
    sentVsFileSize: Number((bytesSent / source.size).toFixed(2)),
    failedTargets,
    failureReasons: Object.fromEntries(failureReasons),
    completeStatus: complete.status,
    underReplicatedChunks: complete.body.underReplicatedChunks ?? null,
  };

  if (!complete.ok) {
    throw new UploadError(`complete failed: ${complete.body.error || `HTTP ${complete.status}`}`, {
      stage: 'complete',
      status: complete.status,
      body: complete.body,
      summary,
    });
  }
  return summary;
}
