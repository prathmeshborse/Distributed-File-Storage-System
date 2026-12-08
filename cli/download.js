// Download a file from the distributed file store.
//
//   npm run download -- <fileId> <outputPath> [--streams 4] [--force] [--json]
//
//   --streams N   how many chunks to fetch at the same time (default 4)
//   --force       overwrite the output file if it already exists
//   --json        print one JSON line with the results
//
// Every chunk is checked against its SHA-256; a bad or unreachable replica is skipped and the
// next one tried. The file appears only when every chunk is verified.
import { stat } from 'node:fs/promises';
import { downloadFile } from '@dfs/client-core';
import { fileSink } from '@dfs/client-core/node';

const MASTER = process.env.MASTER_URL || 'http://localhost:3000';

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
const fail = (message) => {
  console.error(`error: ${message}`);
  process.exit(1);
};

if (!args.fileId || !args.out) {
  fail('usage: npm run download -- <fileId> <outputPath> [--streams 4] [--force] [--json]');
}
if (
  !args.force &&
  (await stat(args.out).then(
    () => true,
    () => false
  ))
) {
  fail(`${args.out} already exists (use --force to overwrite)`);
}

function onEvent(e) {
  if (e.type === 'manifest') {
    log(
      `file: ${e.filename}, ${(e.totalSize / 1024 / 1024).toFixed(1)} MiB, ${e.chunks.length} chunks, ${args.streams} parallel streams`
    );
    log('downloading and verifying:');
  } else if (e.type === 'failover') {
    log(`   chunk ${e.index}: ${e.node} skipped (${e.reason}), trying the next replica`);
  } else if (e.type === 'chunk-done' && (e.done % 10 === 0 || e.done === e.total)) {
    log(`   downloaded ${e.done}/${e.total} chunks`);
  }
}

const sink = await fileSink(args.out);
try {
  const r = await downloadFile({
    masterUrl: MASTER,
    fileId: args.fileId,
    sink,
    streams: args.streams,
    onEvent,
  });
  if (args.json) {
    console.log(JSON.stringify(r));
  } else {
    log('\n--- result ---');
    log(`saved to           ${r.output}`);
    log(`download time      ${r.downloadSeconds}s  (${r.downloadMiBps} MiB/s)`);
    log(`failovers          ${r.failovers} (replicas skipped because of errors or corrupt data)`);
    log(`corrupt replicas   ${r.corruptReplicas}`);
    log('every chunk was verified against its SHA-256 before being written.');
  }
} catch (err) {
  await sink.abort();
  const reason = err.cause?.code ? `${err.message} (${err.cause.code})` : err.message;
  console.error(`download failed: ${reason}`);
  console.error('no output file was written.');
  if (err.cause?.code === 'ECONNREFUSED') console.error(`is the Master running at ${MASTER}?`);
  process.exitCode = 1;
}
