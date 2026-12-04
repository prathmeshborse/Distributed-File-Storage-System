import assert from 'node:assert/strict';
import { planRepairs } from './repairPlan.js';
import { runRepairCycle, startRepairLoop } from './repairCycle.js';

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

const H = (ch) => ch.repeat(64);
const addr = (id) => `http://${id}`;
const ALIVE = ['n1', 'n2', 'n3', 'n4', 'n5'].map((id) => ({ id, address: addr(id) }));

// A location row. nodeStatus 'alive' by default; deadFor = seconds since the node died.
const copy = (node, { status = 'committed', nodeStatus = 'alive', deadFor = null } = {}) => ({
  node,
  status,
  nodeStatus,
  address: addr(node),
  deadForSeconds: nodeStatus === 'dead' ? deadFor : null,
});
const chunk = (index, copies, hash = H(String(index % 10))) => ({
  chunkId: `c${index}`,
  index,
  hash,
  size: 5,
  copies,
});

const inOrder = (...ids) => () => ids;
const plan = (chunks, opts = {}) =>
  planRepairs({
    chunks,
    aliveNodes: opts.alive || ALIVE,
    placementFor: opts.placementFor || inOrder('n1', 'n2', 'n3', 'n4', 'n5'),
    replicas: 3,
    graceSeconds: 60,
  });

console.log('\nRepair tests\n');

// ---------- planRepairs ----------
await test('a healthy chunk (3 alive copies) needs nothing', () => {
  const r = plan([chunk(0, [copy('n1'), copy('n2'), copy('n3')])]);
  assert.deepEqual(r, { plans: [], skipped: [] });
});

await test('2 alive copies: need 1, target is the first ring candidate not holding the chunk', () => {
  const r = plan([chunk(0, [copy('n1'), copy('n2')])]);
  assert.equal(r.plans.length, 1);
  assert.equal(r.plans[0].need, 1);
  assert.deepEqual(r.plans[0].targets.map((t) => t.node), ['n3']);
  assert.deepEqual(r.plans[0].sources.map((s) => s.node).sort(), ['n1', 'n2']);
});

await test('1 alive copy: need 2 and two different targets', () => {
  const r = plan([chunk(0, [copy('n2')])]);
  assert.equal(r.plans[0].need, 2);
  assert.deepEqual(r.plans[0].targets.map((t) => t.node), ['n1', 'n3']);
});

await test('the ring preference order decides the target', () => {
  const r = plan([chunk(0, [copy('n1'), copy('n2')])], { placementFor: inOrder('n5', 'n4', 'n3') });
  assert.deepEqual(r.plans[0].targets.map((t) => t.node), ['n5']);
});

await test('a copy on a node that died RECENTLY still counts, so no repair yet (grace period)', () => {
  const r = plan([chunk(0, [copy('n1'), copy('n2'), copy('n3', { nodeStatus: 'dead', deadFor: 30 })])]);
  assert.deepEqual(r, { plans: [], skipped: [] });
});

await test('a copy on a node dead LONGER than the grace period is replaced', () => {
  const r = plan([chunk(0, [copy('n1'), copy('n2'), copy('n3', { nodeStatus: 'dead', deadFor: 90 })])]);
  assert.equal(r.plans.length, 1);
  assert.equal(r.plans[0].need, 1);
  assert.deepEqual(r.plans[0].targets.map((t) => t.node), ['n4']); // n3 is a holder, so never chosen
});

await test('no live copy: skipped with a clear reason, never planned', () => {
  const r = plan([chunk(0, [copy('n1', { nodeStatus: 'dead', deadFor: 500 })])]);
  assert.equal(r.plans.length, 0);
  assert.equal(r.skipped[0].reason, 'no live copy to copy from');
});

await test('pending and lost rows are not copies, and their nodes are not targets', () => {
  const r = plan([
    chunk(0, [copy('n1'), copy('n2'), copy('n3', { status: 'lost' }), copy('n4', { status: 'pending' })]),
  ]);
  assert.equal(r.plans[0].need, 1);
  assert.deepEqual(r.plans[0].targets.map((t) => t.node), ['n5']);
  assert.deepEqual(r.plans[0].sources.map((s) => s.node).sort(), ['n1', 'n2']);
});

await test('not enough eligible nodes: a partial plan that reports how many are missing', () => {
  const two = ALIVE.slice(0, 2); // only n1 and n2 are alive
  const r = plan([chunk(0, [copy('n1')])], { alive: two });
  assert.equal(r.plans[0].need, 2);
  assert.deepEqual(r.plans[0].targets.map((t) => t.node), ['n2']);
  assert.equal(r.plans[0].shortBy, 1);
});

await test('no eligible node at all: skipped', () => {
  const two = ALIVE.slice(0, 2);
  const r = plan([chunk(0, [copy('n1'), copy('n2')])], { alive: two });
  assert.equal(r.plans.length, 0);
  assert.equal(r.skipped[0].reason, 'no eligible node to copy to');
});

await test('a ring candidate that is not alive is never chosen', () => {
  const r = plan([chunk(0, [copy('n1'), copy('n2')])], { placementFor: inOrder('n9', 'n3') });
  assert.deepEqual(r.plans[0].targets.map((t) => t.node), ['n3']);
});

// ---------- runRepairCycle (with fakes) ----------
function makeEnv(chunks, overrides = {}) {
  const env = {
    chunks,
    copies: [],
    recorded: [],
    logs: [],
    receiptsOk: true,
    failSources: new Set(),
    findCandidates: async () => env.chunks,
    getAliveNodes: async () => ALIVE,
    makePlacement: () => inOrder('n1', 'n2', 'n3', 'n4', 'n5'),
    copyChunk: async ({ chunk: c, source, target }) => {
      env.copies.push([c.index, source.node, target.node]);
      if (env.failSources.has(source.node)) throw new Error(`${source.node} unreachable`);
      return `receipt-${target.node}`;
    },
    verifyReceipt: (receipt, hash, node) => env.receiptsOk && receipt === `receipt-${node}`,
    recordCopy: async (chunkId, nodeId) => env.recorded.push([chunkId, nodeId]),
    replicas: 3,
    graceSeconds: 60,
    log: (m) => env.logs.push(m),
    ...overrides,
  };
  return env;
}

await test('cycle: copies a missing replica, verifies the receipt, records it', async () => {
  const env = makeEnv([chunk(0, [copy('n1'), copy('n2')])]);
  const s = await runRepairCycle(env);
  assert.equal(s.copied, 1);
  assert.deepEqual(env.recorded, [['c0', 'n3']]);
});

await test('cycle: an invalid receipt is NOT recorded', async () => {
  const env = makeEnv([chunk(0, [copy('n1'), copy('n2')])]);
  env.receiptsOk = false;
  const s = await runRepairCycle(env);
  assert.equal(s.copied, 0);
  assert.equal(s.failed, 1);
  assert.deepEqual(env.recorded, []);
});

await test('cycle: if one source fails, it falls back to the other source', async () => {
  const env = makeEnv([chunk(0, [copy('n1'), copy('n2')])]);
  env.failSources.add('n1');
  const s = await runRepairCycle(env);
  assert.equal(s.copied, 1);
  assert.ok(env.copies.some(([, src]) => src === 'n1'), 'n1 should have been tried');
  assert.ok(env.copies.some(([, src]) => src === 'n2'), 'n2 should have been the fallback');
  assert.deepEqual(env.recorded, [['c0', 'n3']]);
});

await test('cycle: if every source fails, nothing is recorded and it counts as failed', async () => {
  const env = makeEnv([chunk(0, [copy('n1'), copy('n2')])]);
  env.failSources.add('n1').add('n2');
  const s = await runRepairCycle(env);
  assert.equal(s.copied, 0);
  assert.equal(s.failed, 1);
  assert.deepEqual(env.recorded, []);
});

await test('cycle: a chunk missing 2 copies gets 2 separate copies', async () => {
  const env = makeEnv([chunk(0, [copy('n2')])]);
  const s = await runRepairCycle(env);
  assert.equal(s.copied, 2);
  assert.deepEqual(env.recorded.map((r) => r[1]), ['n1', 'n3']);
});

await test('cycle: the throttle limits copies per pass', async () => {
  const chunks = [0, 1, 2, 3].map((i) => chunk(i, [copy('n1'), copy('n2')]));
  const env = makeEnv(chunks, { maxCopies: 2 });
  const s = await runRepairCycle(env);
  assert.equal(s.copied, 2);
  assert.equal(env.recorded.length, 2);
  const s2 = await runRepairCycle({ ...env, chunks: chunks.slice(2) });
  assert.equal(s2.copied, 2); // the rest is picked up by the next pass
});

await test('cycle: FAIL STATIC when the state cannot be read', async () => {
  const env = makeEnv([chunk(0, [copy('n1')])], {
    findCandidates: async () => {
      throw new Error('database unreachable');
    },
  });
  const s = await runRepairCycle(env);
  assert.equal(s.error, 'database unreachable');
  assert.deepEqual(env.copies, []);
  assert.deepEqual(env.recorded, []);
});

await test('cycle: nothing to do when every chunk is healthy', async () => {
  const env = makeEnv([chunk(0, [copy('n1'), copy('n2'), copy('n3')])]);
  const s = await runRepairCycle(env);
  assert.equal(s.planned, 0);
  assert.deepEqual(env.copies, []);
});

await test('cycle: sources are rotated per chunk so one node does not serve every copy', async () => {
  const chunks = [0, 1].map((i) => chunk(i, [copy('n1'), copy('n2')]));
  const env = makeEnv(chunks);
  await runRepairCycle(env);
  const firstSourceByChunk = [0, 1].map((i) => env.copies.find(([idx]) => idx === i)[1]);
  assert.notEqual(firstSourceByChunk[0], firstSourceByChunk[1]);
});

// ---------- startRepairLoop ----------
await test('loop: passes never overlap', async () => {
  let release;
  const env = makeEnv([chunk(0, [copy('n1'), copy('n2')])], {
    findCandidates: () =>
      new Promise((resolve) => {
        release = () => resolve(env.chunks);
      }),
  });
  const loop = startRepairLoop({ ...env, intervalMs: 1e9 });
  const first = loop.tick();
  const second = await loop.tick(); // arrives while the first is still waiting
  assert.equal(second, null);
  release();
  await first;
  assert.equal(env.recorded.length, 1);
  loop.stop();
});

await test('loop: a long outage is logged once, and recovery once', async () => {
  let down = true;
  const env = makeEnv([chunk(0, [copy('n1'), copy('n2')])], {
    findCandidates: async () => {
      if (down) throw new Error('database unreachable');
      return env.chunks;
    },
  });
  const loop = startRepairLoop({ ...env, intervalMs: 1e9 });
  await loop.tick();
  await loop.tick();
  await loop.tick();
  assert.equal(env.logs.filter((l) => l.includes('cannot read state')).length, 1);
  down = false;
  await loop.tick();
  assert.ok(env.logs.some((l) => l.includes('readable again')));
  assert.equal(env.recorded.length, 1);
  loop.stop();
});

await test('loop: an unrepairable chunk is logged once, not every pass', async () => {
  const env = makeEnv([chunk(0, [copy('n1', { nodeStatus: 'dead', deadFor: 999 })])]);
  const loop = startRepairLoop({ ...env, intervalMs: 1e9 });
  await loop.tick();
  await loop.tick();
  await loop.tick();
  assert.equal(env.logs.filter((l) => l.includes('cannot be repaired')).length, 1);
  loop.stop();
});

// ---------- nodes that stopped answering (avoidNodes) ----------
await test('avoid: an avoided node is never chosen as a target', () => {
  const r = planRepairs({
    chunks: [chunk(0, [copy('n1'), copy('n2')])],
    aliveNodes: ALIVE,
    placementFor: inOrder('n3', 'n4', 'n5'),
    replicas: 3,
    graceSeconds: 60,
    avoidNodes: new Set(['n3']),
  });
  assert.deepEqual(r.plans[0].targets.map((t) => t.node), ['n4']);
});

await test('avoid: an avoided node is not used as a source, but its copy still counts', () => {
  // n1, n2, n3 all hold the chunk, n3 stopped answering: still 3 copies, so no extra replica
  const healthy = planRepairs({
    chunks: [chunk(0, [copy('n1'), copy('n2'), copy('n3')])],
    aliveNodes: ALIVE, placementFor: inOrder('n4', 'n5'), replicas: 3, graceSeconds: 60,
    avoidNodes: new Set(['n3']),
  });
  assert.deepEqual(healthy, { plans: [], skipped: [] });

  // n1 and n2 hold it, n1 stopped answering: n2 is the only usable source
  const r = planRepairs({
    chunks: [chunk(0, [copy('n1'), copy('n2')])],
    aliveNodes: ALIVE, placementFor: inOrder('n3', 'n4'), replicas: 3, graceSeconds: 60,
    avoidNodes: new Set(['n1']),
  });
  assert.deepEqual(r.plans[0].sources.map((x) => x.node), ['n2']);
  assert.equal(r.plans[0].need, 1, 'the avoided node is expected back, so only one copy is missing');
});

const unreachable = (msg) => Object.assign(new Error(msg), { targetUnreachable: true });

await test('cycle: an unreachable TARGET is not retried with other sources, and later chunks aimed at it wait', async () => {
  const chunks = [0, 1].map((i) => chunk(i, [copy('n1'), copy('n2')]));
  const env = makeEnv(chunks, {
    copyChunk: async ({ target }) => {
      env.copies.push([target.node]);
      if (target.node === 'n3') throw unreachable('ECONNREFUSED');
      return `receipt-${target.node}`;
    },
  });
  const s = await runRepairCycle(env);
  assert.equal(env.copies.length, 1, 'only ONE attempt: no second source, no second chunk');
  assert.deepEqual(s.unreachableTargets, ['n3']);
  assert.equal(s.deferred, 2);
  assert.equal(s.failed, 0);
  assert.deepEqual(env.recorded, []);
});

await test('cycle: avoidNodes passed in are not used as targets', async () => {
  const env = makeEnv([chunk(0, [copy('n1'), copy('n2')])], { avoidNodes: new Set(['n3']) });
  const s = await runRepairCycle(env);
  assert.equal(s.copied, 1);
  assert.deepEqual(env.recorded, [['c0', 'n4']]);
});

await test('loop: avoids a node that stopped answering, picks another next pass, retries it after the avoid time', async () => {
  let clock = 1_000_000;
  const attempts = [];
  const env = makeEnv([chunk(0, [copy('n1'), copy('n2')])], {
    copyChunk: async ({ target }) => {
      attempts.push(target.node);
      if (target.node === 'n3') throw unreachable('ECONNREFUSED');
      return `receipt-${target.node}`;
    },
  });
  const loop = startRepairLoop({ ...env, intervalMs: 1e9, avoidMs: 30_000, now: () => clock });

  const first = await loop.tick();
  assert.equal(first.copied, 0);
  assert.equal(first.deferred, 1);

  const second = await loop.tick(); // n3 is avoided now, so n4 is chosen
  assert.equal(second.copied, 1);

  clock += 31_000; // the avoid time is over
  await loop.tick();

  assert.deepEqual(attempts, ['n3', 'n4', 'n3']);
  assert.equal(env.logs.filter((l) => l.includes('is not answering')).length, 2);
  loop.stop();
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);