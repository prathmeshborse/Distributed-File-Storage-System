import { sha256Hex } from './hash.js';
import { getJson } from './api.js';
import { describeFetchError } from './upload.js';

export class DownloadError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DownloadError';
    Object.assign(this, details);
  }
}

// Download one file. Works in Node and in the browser.
//
//   sink    { write(offset, bytes), finish(), abort() }   see node.js
//
// For every chunk it tries the nodes in the manifest one after another. A node that is down,
// returns an error, or returns bytes whose SHA-256 does not match is skipped (failover).
// All or nothing: on any unrecoverable chunk, sink.abort() is called and DownloadError thrown.
//
// Events:
//   { type: 'manifest', fileId, filename, totalSize, chunks: [{ index, size, nodes }] }
//   { type: 'failover', index, node, reason }
//   { type: 'chunk-done', index, node, done, total }
export async function downloadFile({ masterUrl, fileId, sink, streams = 4, onEvent = () => {}, signal }) {
  const emit = (e) => {
    try {
      onEvent(e);
    } catch {
      // ignore listener errors
    }
  };
  if (!Number.isInteger(streams) || streams < 1 || streams > 32) {
    throw new DownloadError('streams must be a whole number between 1 and 32');
  }

  let t = Date.now();
  const res = await getJson(`${masterUrl}/api/files/${fileId}/manifest`, signal);
  if (!res.ok) {
    throw new DownloadError(`manifest failed: ${res.body.error || `HTTP ${res.status}`}`, {
      status: res.status,
      body: res.body,
    });
  }
  const manifest = res.body;
  const { chunks } = manifest;
  const manifestSeconds = (Date.now() - t) / 1000;
  emit({
    type: 'manifest',
    fileId,
    filename: manifest.filename,
    totalSize: manifest.totalSize,
    chunks: chunks.map((c) => ({ index: c.index, size: c.size, nodes: c.targets.map((x) => x.node) })),
  });

  // Where each chunk goes in the output (chunks are in order, so offsets add up).
  const offsets = [];
  let running = 0;
  for (const c of chunks) {
    offsets.push(running);
    running += c.size;
  }
  if (running !== manifest.totalSize) {
    throw new DownloadError(
      `manifest is inconsistent: chunks add up to ${running} bytes, file says ${manifest.totalSize}`
    );
  }

  const stats = { failovers: 0, corruptReplicas: 0 };

  async function fetchChunk(chunk) {
    const reasons = [];
    for (const target of chunk.targets) {
      let reason;
      try {
        const r = await fetch(target.url, { headers: { Authorization: `Bearer ${target.ticket}` }, signal });
        if (!r.ok) {
          reason = `HTTP ${r.status}`;
        } else {
          const data = new Uint8Array(await r.arrayBuffer());
          // Never trust bytes from the network: check size and fingerprint.
          if (data.length === chunk.size && (await sha256Hex(data)) === chunk.hash) {
            return { data, node: target.node };
          }
          reason = 'corrupt data';
          stats.corruptReplicas++;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        reason = describeFetchError(err);
      }
      stats.failovers++;
      reasons.push(`${target.node}: ${reason}`);
      emit({ type: 'failover', index: chunk.index, node: target.node, reason });
    }
    const detail = reasons.length ? reasons.join(', ') : 'no replica is available';
    throw new DownloadError(`chunk ${chunk.index} could not be fetched (${detail})`, { index: chunk.index });
  }

  t = Date.now();
  let nextIndex = 0;
  let done = 0;
  let firstError = null;

  async function worker() {
    while (!firstError) {
      const i = nextIndex++;
      if (i >= chunks.length) return;
      try {
        const { data, node } = await fetchChunk(chunks[i]);
        await sink.write(offsets[i], data);
        done++;
        emit({ type: 'chunk-done', index: i, node, done, total: chunks.length });
      } catch (err) {
        firstError ??= err; // stop everyone at the first chunk that cannot be fetched
        return;
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(streams, chunks.length) }, worker));
  } catch (err) {
    firstError ??= err;
  }
  const downloadSeconds = (Date.now() - t) / 1000;

  if (firstError) {
    await sink.abort();
    throw firstError;
  }
  const output = await sink.finish();

  const MIB = 1024 * 1024;
  return {
    file: manifest.filename,
    output,
    fileMiB: Number((manifest.totalSize / MIB).toFixed(2)),
    chunks: chunks.length,
    streams,
    manifestSeconds: Number(manifestSeconds.toFixed(3)),
    downloadSeconds: Number(downloadSeconds.toFixed(3)),
    downloadMiBps: Number((manifest.totalSize / MIB / Math.max(downloadSeconds, 0.001)).toFixed(2)),
    failovers: stats.failovers,
    corruptReplicas: stats.corruptReplicas,
  };
}
