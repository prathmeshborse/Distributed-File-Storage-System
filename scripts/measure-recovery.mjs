// Measures how long the cluster takes to heal after a node is killed.
//
//   node scripts/measure-recovery.mjs node-3          (kills node-3 with SIGKILL, then times everything)
//   node scripts/measure-recovery.mjs node-3 --json
//
// Needs: Master, Redis, Postgres and all 5 nodes running, and some uploaded data on that node.
// Bring the node back afterwards with:  bash scripts/start-node.sh 3
//
// It reports three times, all counted from the moment of the kill:
//   detected     the Master marked the node dead (heartbeat detection)
//   exposed      how long some chunks had fewer than 3 healthy copies
//   recovered    every chunk is back to 3 healthy copies
// Expect roughly: detection 11-19s, then the grace period (60s by default), then the copy time.
import { execSync } from 'node:child_process';

const MASTER = process.env.MASTER_URL || 'http://localhost:3000';
const nodeId = process.argv[2];
const asJson = process.argv.includes('--json');

const match = /^node-([1-5])$/.exec(nodeId || '');
if (!match) {
  console.error('usage: node scripts/measure-recovery.mjs <node-1 ... node-5> [--json]');
  process.exit(1);
}
const port = 4000 + Number(match[1]);
const log = (...a) => {
  if (!asJson) console.log(...a);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (p) => (await fetch(`${MASTER}${p}`)).json();

async function nodeStatus() {
  const rows = await get('/api/admin/nodes');
  return rows.find((n) => n.id === nodeId)?.status;
}

// 1) Start from a healthy cluster, otherwise the numbers mean nothing.
const first = await get('/api/admin/replication');
if (first.total === 0) {
  console.error('there are no completed files yet. Upload something first.');
  process.exit(1);
}
if ((await nodeStatus()) !== 'alive') {
  console.error(`${nodeId} is not alive. Start it first (bash scripts/start-node.sh ${match[1]}).`);
  process.exit(1);
}
log(`waiting until every chunk has ${first.replicas} healthy copies (currently ${first.underReplicated} under-replicated)...`);
for (let i = 0; i < 240; i++) {
  if ((await get('/api/admin/replication')).underReplicated === 0) break;
  await sleep(500);
  if (i === 239) {
    console.error('the cluster did not become fully healthy within 2 minutes; fix that first.');
    process.exit(1);
  }
}

// 2) Kill the node.
let pid;
try {
  pid = execSync(`lsof -ti tcp:${port} -sTCP:LISTEN`).toString().trim().split('\n')[0];
} catch {
  console.error(`nothing is listening on port ${port}, so ${nodeId} is not running`);
  process.exit(1);
}
const t0 = Date.now();
process.kill(Number(pid), 'SIGKILL');
log(`\nkilled ${nodeId} (pid ${pid}). Watching the cluster heal...`);

// 3) Watch.
const secs = (t) => Number(((t - t0) / 1000).toFixed(1));
let detectedAt = null;
let exposedAt = null;
let recoveredAt = null;
let maxUnder = 0;
const TIMEOUT_MS = 10 * 60 * 1000;

while (Date.now() - t0 < TIMEOUT_MS) {
  await sleep(500);
  const now = Date.now();

  if (detectedAt === null && (await nodeStatus()) === 'dead') {
    detectedAt = now;
    log(`  ${secs(now)}s  Master marked ${nodeId} dead`);
  }

  const rep = await get('/api/admin/replication');
  maxUnder = Math.max(maxUnder, rep.underReplicated);

  if (exposedAt === null && rep.underReplicated > 0) {
    exposedAt = now;
    log(`  ${secs(now)}s  ${rep.underReplicated} chunk(s) now have fewer than ${rep.replicas} healthy copies`);
  }
  if (exposedAt !== null && rep.underReplicated === 0) {
    recoveredAt = now;
    log(`  ${secs(now)}s  every chunk is back to ${rep.replicas} healthy copies`);
    break;
  }
  if (detectedAt !== null && exposedAt === null && now - detectedAt > 10000) {
    console.error(`${nodeId} held no chunks, so nothing needed repair. Pick a node that stores data.`);
    process.exit(1);
  }
}

if (recoveredAt === null) {
  console.error('the cluster did not recover within 10 minutes. Is the repair loop running?');
  process.exit(1);
}

const result = {
  nodeId,
  chunksAffected: maxUnder,
  detectedSeconds: secs(detectedAt),
  exposedSeconds: Number(((recoveredAt - exposedAt) / 1000).toFixed(1)),
  recoveredSeconds: secs(recoveredAt),
};
if (asJson) {
  console.log(JSON.stringify(result));
} else {
  log('\n--- result ---');
  log(`chunks affected    ${result.chunksAffected}`);
  log(`detected after     ${result.detectedSeconds}s`);
  log(`fully recovered    ${result.recoveredSeconds}s after the kill`);
  log(`time under-replicated: ${result.exposedSeconds}s`);
}