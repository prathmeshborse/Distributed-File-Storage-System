// Upload a file to the distributed file store.
//
//   node client/upload.mjs <file> [--streams 4] [--json]
//
//   --streams N   how many chunks to upload at the same time (default 4)
//   --json        print one JSON line with the results (for benchmark scripts)
//
// Needs: Master on :3000 and the storage nodes running.
import { open, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const MASTER = process.env.MASTER_URL || 'http://localhost:3000';
const CHUNK_SIZE = 5 * 1024 * 1024; // 5 MiB
const MAX_CHUNKS = 2000;            // must match the Master's limit
const MAX_ATTEMPTS = 2;             // one retry for network errors and 5xx
const MIB = 1024 * 1024;

// ---------- arguments ----------
function parseArgs(argv) {
  const args = { file: null, streams: 4, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--streams') args.streams = Number(argv[++i]);
    else if (argv[i] === '--json') args.json = true;
    else if (!args.file) args.file = argv[i];
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const log = (...a) => {
  if (!args.json) console.log(...a);
};

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

if (!args.file) fail('usage: node client/upload.mjs <file> [--streams 4] [--json]');
if (!Number.isInteger(args.streams) || args.streams < 1 || args.streams > 32) {
  fail('--streams must be a whole number between 1 and 32');
}

// ---------- helpers ----------
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const seconds = (startMs) => (Date.now() - startMs) / 1000;

// Read exactly `length` bytes starting at `position`.
async function readChunk(fh, position, length) {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, position);
  if (bytesRead !== length) throw new Error(`short read at ${position}: got ${bytesRead} of ${length}`);
  return buf;
}

// Send one chunk to one node. Returns { ok, node, receipt } or { ok: false, node, error }.
async function putChunk(target, data) {
  let lastError = 'unknown error';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(target.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${target.ticket}` },
        body: data,
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.receipt) return { ok: true, node: target.node, receipt: body.receipt };
      lastError = `HTTP ${res.status}`;
      if (res.status < 500) break; // 4xx (bad ticket, bad hash) will not improve by retrying
    } catch (err) {
      lastError = err.cause?.code || err.message; // e.g. ECONNREFUSED when a node is down
    }
  }
  return { ok: false, node: target.node, error: lastError };
}

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, body };
}

// ---------- main ----------
async function main() {
  const fileSize = (await stat(args.file)).size;
  if (fileSize === 0) fail('file is empty');
  const totalChunks = Math.ceil(fileSize / CHUNK_SIZE);
  if (totalChunks > MAX_CHUNKS) fail(`file is too large (max ${MAX_CHUNKS} chunks = ${(MAX_CHUNKS * 5) / 1024} GB)`);

  log(`file: ${path.basename(args.file)}, ${(fileSize / MIB).toFixed(1)} MiB, ${totalChunks} chunks, ${args.streams} parallel streams`);

  const fh = await open(args.file, 'r');
  try {
    // ----- Pass 1: hash every chunk (one chunk in memory at a time) -----
    let t = Date.now();
    const chunks = [];
    for (let i = 0; i < totalChunks; i++) {
      const size = Math.min(CHUNK_SIZE, fileSize - i * CHUNK_SIZE);
      const data = await readChunk(fh, i * CHUNK_SIZE, size);
      chunks.push({ index: i, hash: sha256(data), size });
    }
    const hashSeconds = seconds(t);
    log(`\n1) hashed ${totalChunks} chunks in ${hashSeconds.toFixed(2)}s`);

    // ----- upload-init: ask the Master where each chunk goes -----
    t = Date.now();
    const init = await postJson(`${MASTER}/api/files/upload-init`, {
      filename: path.basename(args.file),
      chunks,
    });
    if (!init.ok) {
      console.error('upload-init failed:', init.status, init.body);
      process.exit(1);
    }
    const plan = init.body;
    const initSeconds = seconds(t);
    log(`2) upload-init: HTTP ${init.status} in ${initSeconds.toFixed(2)}s (fileId ${plan.fileId}, ${plan.replicas} replicas)`);

    // ----- Pass 2: upload with a bounded pool of workers -----
    t = Date.now();
    const confirmations = new Array(totalChunks);
    let nextIndex = 0;
    let done = 0;
    let bytesSent = 0;
    let failedTargets = 0;
    const failureReasons = new Map(); // "node-1: ECONNREFUSED" -> how many times

    async function uploadChunk(i) {
      const planned = plan.chunks[i];
      if (planned.hash !== chunks[i].hash) throw new Error(`Master returned a different hash for chunk ${i}`);

      const data = await readChunk(fh, i * CHUNK_SIZE, chunks[i].size);
      // All replicas of this chunk are sent at the same time.
      const results = await Promise.all(planned.targets.map((target) => putChunk(target, data)));

      bytesSent += data.length * planned.targets.length;
      failedTargets += results.filter((r) => !r.ok).length;
      for (const r of results) {
        if (r.ok) continue;
        const key = `${r.node}: ${r.error}`;
        failureReasons.set(key, (failureReasons.get(key) || 0) + 1);
      }
      confirmations[i] = results.filter((r) => r.ok).map(({ node, receipt }) => ({ node, receipt }));

      done++;
      if (done % 10 === 0 || done === totalChunks) log(`   uploaded ${done}/${totalChunks} chunks`);
    }

    // Each worker keeps taking the next chunk until none are left.
    async function worker() {
      while (true) {
        const i = nextIndex++; // safe: JavaScript runs one piece of code at a time
        if (i >= totalChunks) return;
        await uploadChunk(i);
      }
    }

    log('3) uploading:');
    await Promise.all(Array.from({ length: Math.min(args.streams, totalChunks) }, worker));
    const uploadSeconds = seconds(t);

    // ----- complete: hand the receipts to the Master -----
    t = Date.now();
    const complete = await postJson(`${MASTER}/api/files/${plan.fileId}/complete`, {
      chunks: confirmations.map((conf, index) => ({ index, confirmations: conf })),
    });
    const completeSeconds = seconds(t);

    // ----- report -----
    const result = {
      fileId: plan.fileId,
      file: path.basename(args.file),
      fileMiB: Number((fileSize / MIB).toFixed(2)),
      chunks: totalChunks,
      streams: args.streams,
      replicas: plan.replicas,
      hashSeconds: Number(hashSeconds.toFixed(3)),
      uploadSeconds: Number(uploadSeconds.toFixed(3)),
      completeSeconds: Number(completeSeconds.toFixed(3)),
      uploadMiBps: Number((fileSize / MIB / uploadSeconds).toFixed(2)),
      sentMiB: Number((bytesSent / MIB).toFixed(3)),
      sentVsFileSize: Number((bytesSent / fileSize).toFixed(2)),
      failedTargets,
      failureReasons: Object.fromEntries(failureReasons),
      completeStatus: complete.status,
      underReplicatedChunks: complete.body.underReplicatedChunks ?? null,
    };

    if (args.json) {
      console.log(JSON.stringify(result));
    } else {
      log(`4) complete: HTTP ${complete.status} in ${completeSeconds.toFixed(2)}s`);
      if (!complete.ok) log('  ', JSON.stringify(complete.body));
      log('\n--- result ---');
      log(`file id            ${result.fileId}   (use this to download it)`);
      log(`upload time        ${result.uploadSeconds}s  (${result.uploadMiBps} MiB/s of file data)`);
      log(`bytes sent         ${result.sentMiB} MiB = ${result.sentVsFileSize}x the file size (${result.replicas} replicas)`);
      log(`failed node writes ${failedTargets}`);
      for (const [reason, count] of failureReasons) log(`   ${reason}  (x${count})`);
      if (failedTargets > 0 && [...failureReasons.keys()].some((k) => k.includes('ECONNREFUSED'))) {
        log('   hint: ECONNREFUSED means that node is not running');
      }
      log(`under-replicated   ${result.underReplicatedChunks} chunk(s)`);
    }

    if (!complete.ok) process.exit(1);
  } finally {
    await fh.close();
  }
}

main().catch((err) => {
  const reason = err.cause?.code ? `${err.message} (${err.cause.code})` : err.message;
  console.error('upload failed:', reason);
  if (err.cause?.code === 'ECONNREFUSED') console.error(`is the Master running at ${MASTER}?`);
  process.exit(1);
});