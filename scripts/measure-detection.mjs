// Measures how long the Master takes to notice that a storage node died.
//
//   node scripts/measure-detection.mjs node-2          (kills node-2 with SIGKILL, then times it)
//   node scripts/measure-detection.mjs node-2 --json
//
// Needs: Master and nodes running, Redis running, and the node must currently be 'alive'.
// After each run, bring the node back with:  bash scripts/start-node.sh 2
//
// Detection time = from the moment the node is killed until /api/admin/nodes reports it 'dead'.
// With a 5s heartbeat, a 16s key lifetime and a 3s monitor loop, expect roughly 11 to 19 seconds.
import { execSync } from 'node:child_process';

const MASTER = process.env.MASTER_URL || 'http://localhost:3000';
const nodeId = process.argv[2];
const asJson = process.argv.includes('--json');

const match = /^node-([1-5])$/.exec(nodeId || '');
if (!match) {
  console.error('usage: node scripts/measure-detection.mjs <node-1 ... node-5> [--json]');
  process.exit(1);
}
const port = 4000 + Number(match[1]);

async function statusOf() {
  const res = await fetch(`${MASTER}/api/admin/nodes`);
  const rows = await res.json();
  return rows.find((n) => n.id === nodeId)?.status;
}

const before = await statusOf();
if (before !== 'alive') {
  console.error(`${nodeId} is '${before}', not 'alive'. Start it (bash scripts/start-node.sh ${match[1]}) and wait for the Master to see it.`);
  process.exit(1);
}

let pid;
try {
  pid = execSync(`lsof -ti tcp:${port} -sTCP:LISTEN`).toString().trim().split('\n')[0];
} catch {
  console.error(`nothing is listening on port ${port}, so ${nodeId} is not running`);
  process.exit(1);
}

const killedAt = Date.now();
process.kill(Number(pid), 'SIGKILL');
if (!asJson) console.log(`killed ${nodeId} (pid ${pid}); waiting for the Master to mark it dead...`);

const TIMEOUT_MS = 90_000;
while (Date.now() - killedAt < TIMEOUT_MS) {
  await new Promise((r) => setTimeout(r, 200));
  if ((await statusOf()) === 'dead') {
    const seconds = (Date.now() - killedAt) / 1000;
    if (asJson) console.log(JSON.stringify({ nodeId, detectionSeconds: Number(seconds.toFixed(2)) }));
    else console.log(`\n${nodeId} marked dead after ${seconds.toFixed(1)} seconds`);
    process.exit(0);
  }
}
console.error(`${nodeId} was not marked dead within ${TIMEOUT_MS / 1000}s. Is the monitor running?`);
process.exit(1);