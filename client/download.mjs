// Download a file from the distributed file store.
//
//   node client/download.mjs <fileId> <outputPath> [--streams 4] [--force] [--json]
//
//   --streams N   how many chunks to fetch at the same time (default 4)
//   --force       overwrite the output file if it already exists
//   --json        print one JSON line with the results
//
// For every chunk it tries the nodes listed in the manifest one after another.
// A node that is down, returns an error, or returns bytes whose SHA-256 does not match
// is skipped, and the next replica is tried (failover).
// The file is written to "<outputPath>.partial" and renamed only when EVERY chunk is verified.
import { open, rename, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const MASTER = process.env.MASTER_URL || 'http://localhost:3000';
const MIB = 1024 * 1024;

// ---------- arguments ----------
function parseArgs(argv) {
  const args = { fileId: null, out: null, streams: 4, force: false, json: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--streams') args.streams = Number(argv[++i]);
    else if (argv[i] === '--force') args.force = true;
    else if (argv[i] === '--json') args.json = true;
    else positional.push(argv[i]);
  }
  [args.fileId, args.out] = positional;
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

if (!args.fileId || !args.out) {
  fail('usage: node client/download.mjs <fileId> <outputPath> [--streams 4] [--force] [--json]');
}
if (!Number.isInteger(args.streams) || args.streams < 1 || args.streams > 32) {
  fail('--streams must be a whole number between 1 and 32');
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const seconds = (startMs) => (Date.now() - startMs) / 1000;
const exists = async (p) => stat(p).then(() => true, () => false);

// Try each replica of one chunk until one returns verified bytes.
async function fetchChunk(chunk, stats) {
  const reasons = [];

  for (const target of chunk.targets) {
    try {
      const res = await fetch(target.url, { headers: { Authorization: `Bearer ${target.ticket}` } });
      if (!res.ok) {
        reasons.push(`${target.node}: HTTP ${res.status}`);
        stats.failovers++;
        continue;
      }
      const data = Buffer.from(await res.arrayBuffer());

      // Never trust bytes from the network: check size and fingerprint.
      if (data.length !== chunk.size || sha256(data) !== chunk.hash) {
        reasons.push(`${target.node}: corrupt data`);
        stats.corruptReplicas++;
        stats.failovers++;
        continue;
      }
      return data;
    } catch (err) {
      reasons.push(`${target.node}: ${err.cause?.code || err.message}`);
      stats.failovers++;
    }
  }

  const detail = reasons.length ? reasons.join(', ') : 'no replica is available';
  throw new Error(`chunk ${chunk.index} could not be fetched (${detail})`);
}

async function main() {
  if (!args.force && (await exists(args.out))) {
    fail(`${args.out} already exists (use --force to overwrite)`);
  }

  // ----- 1) manifest -----
  let t = Date.now();
  const res = await fetch(`${MASTER}/api/files/${args.fileId}/manifest`);
  const manifest = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`manifest failed: HTTP ${res.status}`, manifest);
    process.exit(1);
  }
  const { chunks } = manifest;
  log(`file: ${manifest.filename}, ${(manifest.totalSize / MIB).toFixed(1)} MiB, ${chunks.length} chunks, ${args.streams} parallel streams`);
  log(`1) manifest: HTTP ${res.status} in ${seconds(t).toFixed(2)}s`);

  // Where each chunk goes in the output file (chunks are in order, so offsets add up).
  const offsets = [];
  let running = 0;
  for (const c of chunks) {
    offsets.push(running);
    running += c.size;
  }
  if (running !== manifest.totalSize) {
    fail(`manifest is inconsistent: chunks add up to ${running} bytes, file says ${manifest.totalSize}`);
  }

  // ----- 2) fetch chunks with a bounded pool of workers -----
  const partial = `${args.out}.partial`;
  const fh = await open(partial, 'w');
  const stats = { failovers: 0, corruptReplicas: 0 };
  let nextIndex = 0;
  let done = 0;
  let firstError = null;

  async function worker() {
    while (!firstError) {
      const i = nextIndex++;
      if (i >= chunks.length) return;
      try {
        const data = await fetchChunk(chunks[i], stats);
        await fh.write(data, 0, data.length, offsets[i]);
        done++;
        if (done % 10 === 0 || done === chunks.length) log(`   downloaded ${done}/${chunks.length} chunks`);
      } catch (err) {
        firstError ??= err; // stop everyone at the first chunk that cannot be fetched
        return;
      }
    }
  }

  log('2) downloading and verifying:');
  t = Date.now();
  await Promise.all(Array.from({ length: Math.min(args.streams, chunks.length) }, worker));
  const downloadSeconds = seconds(t);
  await fh.close();

  // ----- 3) all or nothing -----
  if (firstError) {
    await rm(partial, { force: true });
    console.error(`download failed: ${firstError.message}`);
    console.error('no output file was written.');
    process.exit(1);
  }
  await rename(partial, args.out);

  const result = {
    file: manifest.filename,
    output: path.resolve(args.out),
    fileMiB: Number((manifest.totalSize / MIB).toFixed(2)),
    chunks: chunks.length,
    streams: args.streams,
    downloadSeconds: Number(downloadSeconds.toFixed(3)),
    downloadMiBps: Number((manifest.totalSize / MIB / downloadSeconds).toFixed(2)),
    failovers: stats.failovers,
    corruptReplicas: stats.corruptReplicas,
  };

  if (args.json) {
    console.log(JSON.stringify(result));
  } else {
    log('\n--- result ---');
    log(`saved to           ${result.output}`);
    log(`download time      ${result.downloadSeconds}s  (${result.downloadMiBps} MiB/s)`);
    log(`failovers          ${result.failovers} (replicas skipped because of errors or corrupt data)`);
    log(`corrupt replicas   ${result.corruptReplicas}`);
    log('every chunk was verified against its SHA-256 before being written.');
  }
}

main().catch((err) => {
  const reason = err.cause?.code ? `${err.message} (${err.cause.code})` : err.message;
  console.error('download failed:', reason);
  if (err.cause?.code === 'ECONNREFUSED') console.error(`is the Master running at ${MASTER}?`);
  process.exit(1);
});