// Measures how long the Master takes to notice that a storage node died.
//
//   npm run measure:detection -- node-2          (kills node-2 with SIGKILL, then times it)
//   npm run measure:detection -- node-2 --json
//   npm run measure:detection -- node-2 --leave-down   (do not restart it afterwards)
//
// Needs: Master, Redis and the cluster controller (npm run nodes). The node must be 'alive'.
// The node is killed and restarted through the controller.
//
// Detection time = from the moment the node is killed until /api/admin/nodes reports it 'dead'.
// With a 5s heartbeat, a 16s key lifetime and a 3s monitor loop, expect roughly 11 to 19 seconds.
import { masterApi, controllerApi } from '@dfs/client-core';

const MASTER = process.env.MASTER_URL || 'http://127.0.0.1:3000';
const CONTROLLER = process.env.CONTROLLER_URL || 'http://127.0.0.1:4100';
const controller = controllerApi(CONTROLLER);
const master = masterApi(MASTER);
const nodeId = process.argv[2];
const asJson = process.argv.includes('--json');
const leaveDown = process.argv.includes('--leave-down');

const match = /^node-([1-5])$/.exec(nodeId || '');
if (!match) {
  console.error('usage: node scripts/measure-detection.mjs <node-1 ... node-5> [--json]');
  process.exit(1);
}

async function statusOf() {
  const rows = (await master.nodes()).body;
  return rows.find((n) => n.id === nodeId)?.status;
}

const before = await statusOf();
if (before !== 'alive') {
  console.error(
    `${nodeId} is '${before}', not 'alive'. Start it (curl -X POST ${CONTROLLER}/nodes/${nodeId}/start) and wait for the Master to see it.`
  );
  process.exit(1);
}

const stopped = await controller.stop(nodeId).catch((err) => ({ ok: false, body: { error: err.message } }));
if (!stopped.ok) {
  console.error(`could not stop ${nodeId} through the controller at ${CONTROLLER}: ${stopped.body.error}`);
  process.exit(1);
}
const killedAt = Date.now();
if (!asJson) console.log(`killed ${nodeId} (SIGKILL); waiting for the Master to mark it dead...`);

async function finish(code) {
  if (!leaveDown) {
    await controller.start(nodeId);
    if (!asJson) console.log(`${nodeId} restarted`);
  }
  process.exit(code);
}

const TIMEOUT_MS = 90_000;
while (Date.now() - killedAt < TIMEOUT_MS) {
  await new Promise((r) => setTimeout(r, 200));
  if ((await statusOf()) === 'dead') {
    const seconds = (Date.now() - killedAt) / 1000;
    if (asJson) console.log(JSON.stringify({ nodeId, detectionSeconds: Number(seconds.toFixed(2)) }));
    else console.log(`\n${nodeId} marked dead after ${seconds.toFixed(1)} seconds`);
    await finish(0);
  }
}
console.error(`${nodeId} was not marked dead within ${TIMEOUT_MS / 1000}s. Is the monitor running?`);
await finish(1);
