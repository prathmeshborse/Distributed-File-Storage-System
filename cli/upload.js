// Upload a file to the distributed file store.
//
//   npm run upload -- <file> [--streams 4] [--delay-ms 0] [--events] [--json]
//
//   --streams N     how many chunks to upload at the same time (default 4)
//   --delay-ms N    slow motion: wait N ms before each chunk (time to stop a node mid-upload)
//   --events        print every upload event as it happens (the same events the UI will draw)
//   --json          print one JSON line with the results (for benchmark scripts)
//
// Needs: the Master on :3000 and the storage nodes running.
import { uploadFile } from '@dfs/client-core';
import { fileSource } from '@dfs/client-core/node';

const MASTER = process.env.MASTER_URL || 'http://127.0.0.1:3000';

function parseArgs(argv) {
  const args = { file: null, streams: 4, delayMs: 0, events: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--streams') args.streams = Number(argv[++i]);
    else if (argv[i] === '--delay-ms') args.delayMs = Number(argv[++i]);
    else if (argv[i] === '--events') args.events = true;
    else if (argv[i] === '--json') args.json = true;
    else if (!args.file) args.file = argv[i];
  }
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

if (!args.file) fail('usage: npm run upload -- <file> [--streams 4] [--delay-ms 0] [--events] [--json]');
if (!Number.isInteger(args.delayMs) || args.delayMs < 0) fail('--delay-ms must be a whole number >= 0');

const failedWhy = new Map(); // "index:node" -> error, filled by replica-failed events

function onEvent(e) {
  if (args.events && !args.json) {
    const { type, ...rest } = e;
    if (type === 'hashing' && rest.done !== rest.total) return; // only the last hashing line
    console.log(`   event ${type.padEnd(16)} ${JSON.stringify(rest).slice(0, 160)}`);
    return;
  }
  switch (e.type) {
    case 'hashing':
      if (e.done === e.total) log(`\n1) hashed ${e.total} chunks`);
      break;
    case 'planned':
      log(`2) upload-init: fileId ${e.fileId}, ${e.replicas} replicas, write quorum ${e.writeQuorum}`);
      log('3) uploading:');
      break;
    case 'replica-failed':
      failedWhy.set(`${e.index}:${e.node}`, e.error);
      break;
    case 'chunk-done':
      if (e.failed.length > 0) {
        const why = e.failed.map((n) => `${n} (${failedWhy.get(`${e.index}:${n}`)})`).join(', ');
        log(`   chunk ${e.index}: stored on ${e.confirmed.join(', ') || 'no node'}, FAILED on ${why}`);
      }
      if (e.done % 10 === 0 || e.done === e.total) log(`   uploaded ${e.done}/${e.total} chunks`);
      break;
    case 'complete-rejected':
      log(`4) complete: HTTP ${e.status} ${e.error}`);
      break;
    default:
  }
}

let source;
try {
  source = await fileSource(args.file);
} catch (err) {
  fail(`cannot read ${args.file} (${err.code || err.message})`);
}

try {
  log(
    `file: ${source.name}, ${(source.size / 1024 / 1024).toFixed(1)} MiB, ${args.streams} parallel streams` +
      (args.delayMs ? `, slow motion ${args.delayMs} ms per chunk` : '')
  );
  const r = await uploadFile({
    masterUrl: MASTER,
    source,
    streams: args.streams,
    chunkDelayMs: args.delayMs,
    onEvent,
  });

  if (args.json) {
    console.log(JSON.stringify(r));
  } else {
    log(`4) complete: HTTP ${r.completeStatus} in ${r.completeSeconds}s`);
    log('\n--- result ---');
    log(`file id            ${r.fileId}   (use this to download it)`);
    log(`upload time        ${r.uploadSeconds}s  (${r.uploadMiBps} MiB/s of file data)`);
    log(`bytes sent         ${r.sentMiB} MiB = ${r.sentVsFileSize}x the file size (${r.replicas} replicas)`);
    log(`failed node writes ${r.failedTargets}`);
    for (const [reason, count] of Object.entries(r.failureReasons)) log(`   ${reason}  (x${count})`);
    if (Object.keys(r.failureReasons).some((k) => k.includes('ECONNREFUSED'))) {
      log('   hint: ECONNREFUSED means that node is not running');
    }
    log(
      `under-replicated   ${r.underReplicatedChunks} chunk(s)${r.underReplicatedChunks ? ' (the repair loop will fix them)' : ''}`
    );
  }
} catch (err) {
  const reason = err.cause?.code ? `${err.message} (${err.cause.code})` : err.message;
  console.error(`upload failed: ${reason}`);
  for (const c of err.body?.failedChunks ?? []) {
    console.error(`   chunk ${c.index}: ${c.confirmed} confirmed copy, ${c.needed} needed`);
  }
  const reasons = Object.entries(err.summary?.failureReasons ?? {});
  if (reasons.length > 0) {
    console.error('failed node writes:');
    for (const [r, count] of reasons) console.error(`   ${r}  (x${count})`);
  }
  if (err.cause?.code === 'ECONNREFUSED') console.error(`is the Master running at ${MASTER}?`);
  process.exitCode = 1;
} finally {
  await source.close();
}
