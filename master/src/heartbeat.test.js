import assert from 'node:assert/strict';
import { signTicket } from './tickets/ticket.js';
import { HEARTBEAT_SUBJECT, verifyHeartbeat, decideStatusChanges } from './heartbeat.js';
import { startMonitor } from './monitor.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.log(`  FAIL  ${name}`);
    console.log(`        ${err.message.split('\n')[0]}`);
    failed++;
  }
}

const SECRET = 'test-secret';
const T0 = 1_700_000_000_000;
const beat = (node, secret = SECRET, now = T0) =>
  signTicket({ op: 'heartbeat', hash: HEARTBEAT_SUBJECT, node }, secret, 10, now);

console.log('\nHeartbeat tests\n');

// ---------- verifyHeartbeat ----------
await test('a fresh heartbeat from the right node is accepted', () => {
  assert.equal(verifyHeartbeat(beat('node-1'), SECRET, 'node-1', T0 + 1000).ok, true);
});

await test('a heartbeat claiming a different node is rejected', () => {
  assert.equal(verifyHeartbeat(beat('node-1'), SECRET, 'node-2', T0).reason, 'wrong node');
});

await test('an old heartbeat is rejected (replay protection)', () => {
  assert.equal(verifyHeartbeat(beat('node-1'), SECRET, 'node-1', T0 + 11 * 1000).reason, 'expired');
});

await test('a heartbeat signed with another secret is rejected (forgery)', () => {
  assert.equal(verifyHeartbeat(beat('node-1', 'evil'), SECRET, 'node-1', T0).reason, 'bad signature');
});

await test('an upload ticket cannot be used as a heartbeat', () => {
  const put = signTicket({ op: 'put', hash: HEARTBEAT_SUBJECT, node: 'node-1' }, SECRET, 10, T0);
  assert.equal(verifyHeartbeat(put, SECRET, 'node-1', T0).reason, 'wrong operation');
});

await test('garbage is rejected as malformed', () => {
  for (const bad of [undefined, '', 'abc', 'a.b.c']) {
    assert.equal(verifyHeartbeat(bad, SECRET, 'node-1', T0).reason, 'malformed');
  }
});

// ---------- decideStatusChanges ----------
const START = 1_000_000;
const AFTER_WARMUP = START + 30_000;
const DURING_WARMUP = START + 5_000;
const base = { startedAt: START, warmupMs: 20_000 };
const nodes = (...pairs) => pairs.map(([id, status]) => ({ id, status }));

await test('alive node with a heartbeat: no change', () => {
  const c = decideStatusChanges({ nodes: nodes(['n1', 'alive']), aliveIds: new Set(['n1']), now: AFTER_WARMUP, ...base });
  assert.deepEqual(c, []);
});

await test('alive node without a heartbeat after warm-up: marked dead', () => {
  const c = decideStatusChanges({ nodes: nodes(['n1', 'alive']), aliveIds: new Set(), now: AFTER_WARMUP, ...base });
  assert.deepEqual(c, [{ id: 'n1', from: 'alive', to: 'dead' }]);
});

await test('no node is declared dead during warm-up (empty Redis after a restart)', () => {
  const c = decideStatusChanges({
    nodes: nodes(['n1', 'alive'], ['n2', 'alive'], ['n3', 'alive']),
    aliveIds: new Set(),
    now: DURING_WARMUP,
    ...base,
  });
  assert.deepEqual(c, []);
});

await test('dead node with a heartbeat is marked alive, even during warm-up', () => {
  const c = decideStatusChanges({ nodes: nodes(['n1', 'dead']), aliveIds: new Set(['n1']), now: DURING_WARMUP, ...base });
  assert.deepEqual(c, [{ id: 'n1', from: 'dead', to: 'alive' }]);
});

await test('dead node without a heartbeat: no change', () => {
  const c = decideStatusChanges({ nodes: nodes(['n1', 'dead']), aliveIds: new Set(), now: AFTER_WARMUP, ...base });
  assert.deepEqual(c, []);
});

await test('draining nodes are never touched', () => {
  for (const alive of [new Set(), new Set(['n1'])]) {
    const c = decideStatusChanges({ nodes: nodes(['n1', 'draining']), aliveIds: alive, now: AFTER_WARMUP, ...base });
    assert.deepEqual(c, []);
  }
});

await test('mixed cluster: only the nodes that changed are reported', () => {
  const c = decideStatusChanges({
    nodes: nodes(['n1', 'alive'], ['n2', 'alive'], ['n3', 'dead'], ['n4', 'dead']),
    aliveIds: new Set(['n1', 'n3']), // n2 stopped beating, n3 came back, n4 still silent
    now: AFTER_WARMUP,
    ...base,
  });
  assert.deepEqual(c, [
    { id: 'n2', from: 'alive', to: 'dead' },
    { id: 'n3', from: 'dead', to: 'alive' },
  ]);
});

// ---------- monitor loop (with fakes instead of Redis and Postgres) ----------
function makeFakes({ statuses, beating }) {
  const db = new Map(Object.entries(statuses));
  const writes = [];
  const logs = [];
  const fake = {
    db,
    writes,
    logs,
    beating, // Set of ids that currently have a heartbeat
    redisDown: false,
    dbDown: false,
    clock: 100_000,
    listNodes: async () => {
      if (fake.dbDown) throw new Error('database unreachable');
      return [...db.entries()].map(([id, status]) => ({ id, status }));
    },
    getHeartbeats: async () => {
      if (fake.redisDown) throw new Error('redis unreachable');
      return new Set(fake.beating);
    },
    setNodeStatus: async (id, to) => {
      writes.push([id, to]);
      db.set(id, to);
    },
    now: () => fake.clock,
    log: (m) => logs.push(m),
  };
  return fake;
}
const makeMonitor = (f, warmupMs = 20_000) =>
  startMonitor({ ...f, intervalMs: 1e9, warmupMs, now: f.now, log: f.log });

await test('monitor marks a silent node dead after warm-up and writes once', async () => {
  const f = makeFakes({ statuses: { n1: 'alive', n2: 'alive' }, beating: new Set(['n1']) });
  const m = makeMonitor(f);
  f.clock += 30_000;
  await m.tick();
  await m.tick(); // second check: nothing changed, so nothing is written
  assert.deepEqual(f.writes, [['n2', 'dead']]);
  m.stop();
});

await test('monitor revives a node when its heartbeat returns', async () => {
  const f = makeFakes({ statuses: { n1: 'dead' }, beating: new Set() });
  const m = makeMonitor(f);
  f.clock += 30_000;
  await m.tick();
  assert.deepEqual(f.writes, []);
  f.beating.add('n1');
  await m.tick();
  assert.deepEqual(f.writes, [['n1', 'alive']]);
  m.stop();
});

await test('monitor does not mark anyone dead during warm-up', async () => {
  const f = makeFakes({ statuses: { n1: 'alive', n2: 'alive' }, beating: new Set() });
  const m = makeMonitor(f);
  f.clock += 5_000;
  await m.tick();
  assert.deepEqual(f.writes, []);
  m.stop();
});

await test('FAIL STATIC: Redis down changes nothing, and logs only once', async () => {
  const f = makeFakes({ statuses: { n1: 'alive', n2: 'alive' }, beating: new Set() });
  const m = makeMonitor(f);
  f.clock += 60_000;
  f.redisDown = true;
  await m.tick();
  await m.tick();
  await m.tick();
  assert.deepEqual(f.writes, [], 'nodes were marked dead because Redis was down');
  assert.equal(f.logs.filter((l) => l.includes('cannot read state')).length, 1);
  m.stop();
});

await test('FAIL STATIC: database down changes nothing', async () => {
  const f = makeFakes({ statuses: { n1: 'alive' }, beating: new Set() });
  const m = makeMonitor(f);
  f.clock += 60_000;
  f.dbDown = true;
  await m.tick();
  assert.deepEqual(f.writes, []);
  m.stop();
});

await test('after Redis recovers, the monitor logs it and resumes normal checks', async () => {
  const f = makeFakes({ statuses: { n1: 'alive', n2: 'alive' }, beating: new Set(['n1']) });
  const m = makeMonitor(f);
  f.clock += 60_000;
  f.redisDown = true;
  await m.tick();
  f.redisDown = false;
  await m.tick();
  assert.ok(f.logs.some((l) => l.includes('readable again')));
  assert.deepEqual(f.writes, [['n2', 'dead']]);
  m.stop();
});

await test('overlapping checks do not run twice at the same time', async () => {
  const f = makeFakes({ statuses: { n1: 'alive' }, beating: new Set() });
  let release;
  f.getHeartbeats = () => new Promise((resolve) => { release = () => resolve(new Set()); });
  const m = makeMonitor(f);
  f.clock += 60_000;
  const first = m.tick();
  const second = await m.tick(); // arrives while the first is still waiting
  assert.deepEqual(second, []);
  release();
  await first;
  assert.deepEqual(f.writes, [['n1', 'dead']]);
  m.stop();
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);