// Integration test for repair, WITHOUT Postgres, Redis or Express.
// It connects the real pieces: the Master's repair cycle and copy call, and the storage node's
// real /replicate handler, over real HTTP and real files on disk.
//
//   node scripts/repair-integration-test.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { runRepairCycle, startRepairLoop } from '../master/src/repairCycle.js';
import { copyChunk } from '../master/src/copyChunk.js';
import { verifyTicket } from '../master/src/tickets/ticket.js';
import { createReplicateHandler } from '../storage-node/src/replicate.js';

const SECRET = 'integration-secret';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const readBody = (req) =>
  new Promise((resolve) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts)));
  });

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

// ---------- five tiny storage nodes: real replicate handler + GET /chunks/:hash from disk ----------
const nodes = {}; // 'node-1' -> { dir, server, address }
for (let i = 1; i <= 5; i++) {
  const id = `node-${i}`;
  const dir = await mkdtemp(path.join(tmpdir(), `repair-${id}-`));
  const replicate = createReplicateHandler({ dataDir: dir, nodeId: id, secret: SECRET });
  const server = http.createServer(async (req, res) => {
    res.status = (c) => ((res.statusCode = c), res);
    res.json = (o) => (res.setHeader('Content-Type', 'application/json'), res.end(JSON.stringify(o)));

    const rep = req.url.match(/^\/replicate\/([^/]+)$/);
    if (rep && req.method === 'POST') {
      req.params = { hash: rep[1] };
      const raw = (await readBody(req)).toString();
      try { req.body = raw ? JSON.parse(raw) : undefined; } catch { req.body = undefined; }
      return replicate(req, res);
    }
    const get = req.url.match(/^\/chunks\/([a-f0-9]{64})$/);
    if (get && req.method === 'GET') {
      const token = (req.headers.authorization || '').split(' ')[1];
      if (!verifyTicket(token, SECRET, { op: 'get', hash: get[1], node: id }).ok) return res.status(401).json({});
      try {
        return res.end(await readFile(chunkFile(id, get[1])));
      } catch {
        return res.status(404).json({});
      }
    }
    res.status(404).json({});
  });
  await new Promise((r) => server.listen(0, r));
  nodes[id] = { dir, server, address: `http://localhost:${server.address().port}` };
}
const chunkFile = (id, hash) => path.join(nodes[id].dir, hash.slice(0, 2), hash.slice(2, 4), hash);
const has = (id, hash) => stat(chunkFile(id, hash)).then(() => true, () => false);

// Put a chunk directly on a node's disk (as if an earlier upload stored it).
async function seed(id, hash, bytes) {
  const f = chunkFile(id, hash);
  await mkdir(path.dirname(f), { recursive: true });
  await writeFile(f, bytes);
}
const bytesFor = (text) => Buffer.from(text.repeat(2000)); // ~16 KB of recognisable data

// ---------- a fake "database": chunks with their location rows ----------
const copyRow = (node, { status = 'committed', nodeStatus = 'alive', deadFor = null } = {}) => ({
  node,
  status,
  nodeStatus,
  address: nodes[node].address,
  deadForSeconds: nodeStatus === 'dead' ? deadFor : null,
});

function makeCycle(chunks, aliveIds) {
  const recorded = [];
  const alive = aliveIds.map((id) => ({ id, address: nodes[id].address }));
  const logs = [];
  return {
    recorded,
    logs,
    run: () =>
      runRepairCycle({
        findCandidates: async () => chunks,
        getAliveNodes: async () => alive,
        // simple fixed preference order, so the test knows which node should be chosen
        makePlacement: () => () => aliveIds,
        copyChunk: (args) => copyChunk(args, SECRET, 5000),
        verifyReceipt: (receipt, hash, node) => verifyTicket(receipt, SECRET, { op: 'stored', hash, node }).ok,
        recordCopy: async (chunkId, nodeId) => recorded.push([chunkId, nodeId]),
        replicas: 3,
        graceSeconds: 60,
        log: (m) => logs.push(m),
      }),
  };
}

console.log('\nRepair integration tests (real HTTP, real files)\n');

await test('a chunk with 2 copies gets a third copy on the right node, byte for byte', async () => {
  const data = bytesFor('alpha');
  const hash = sha(data);
  await seed('node-1', hash, data);
  await seed('node-2', hash, data);
  const chunks = [{ chunkId: 'c1', index: 0, hash, size: data.length, copies: [copyRow('node-1'), copyRow('node-2')] }];

  const cycle = makeCycle(chunks, ['node-1', 'node-2', 'node-3', 'node-4', 'node-5']);
  const s = await cycle.run();

  assert.equal(s.copied, 1, JSON.stringify(cycle.logs));
  assert.deepEqual(cycle.recorded, [['c1', 'node-3']]); // first ring candidate that holds nothing
  assert.deepEqual(await readFile(chunkFile('node-3', hash)), data);
});

await test('a CORRUPT source copy is refused; repair falls back to the good copy', async () => {
  const data = bytesFor('bravo');
  const hash = sha(data);
  const bad = Buffer.from(data);
  bad[10] ^= 0xff;
  await seed('node-1', hash, bad); // damaged on disk, still marked committed in the "database"
  await seed('node-2', hash, data);
  const chunks = [{ chunkId: 'c2', index: 0, hash, size: data.length, copies: [copyRow('node-1'), copyRow('node-2')] }];

  const cycle = makeCycle(chunks, ['node-1', 'node-2', 'node-3', 'node-4', 'node-5']);
  const s = await cycle.run();

  assert.equal(s.copied, 1, JSON.stringify(cycle.logs));
  assert.deepEqual(await readFile(chunkFile('node-3', hash)), data, 'the new copy must be the GOOD data');
  assert.ok(cycle.logs.some((l) => l.includes('does not match')), 'the corrupt source should have been detected');
});

await test('a source node that is DOWN is skipped and the other source is used', async () => {
  const data = bytesFor('charlie');
  const hash = sha(data);
  await seed('node-4', hash, data);
  await seed('node-5', hash, data);
  const down = { ...copyRow('node-4'), address: 'http://localhost:1' }; // nothing listens on port 1
  const chunks = [{ chunkId: 'c3', index: 0, hash, size: data.length, copies: [down, copyRow('node-5')] }];

  const cycle = makeCycle(chunks, ['node-1', 'node-2', 'node-3', 'node-4', 'node-5']);
  const s = await cycle.run();

  assert.equal(s.copied, 1, JSON.stringify(cycle.logs));
  assert.deepEqual(await readFile(chunkFile('node-1', hash)), data);
});

await test('a chunk with only 1 copy gets TWO new copies on two different nodes', async () => {
  const data = bytesFor('delta');
  const hash = sha(data);
  await seed('node-5', hash, data);
  const chunks = [{ chunkId: 'c4', index: 0, hash, size: data.length, copies: [copyRow('node-5')] }];

  const cycle = makeCycle(chunks, ['node-1', 'node-2', 'node-3', 'node-4', 'node-5']);
  const s = await cycle.run();

  assert.equal(s.copied, 2, JSON.stringify(cycle.logs));
  assert.deepEqual(cycle.recorded.map((r) => r[1]), ['node-1', 'node-2']);
  assert.equal(await has('node-1', hash), true);
  assert.equal(await has('node-2', hash), true);
});

await test('a copy on a node that died LONG ago is replaced on an alive node', async () => {
  const data = bytesFor('echo');
  const hash = sha(data);
  await seed('node-1', hash, data);
  await seed('node-2', hash, data);
  const chunks = [{
    chunkId: 'c5', index: 0, hash, size: data.length,
    copies: [copyRow('node-1'), copyRow('node-2'), copyRow('node-3', { nodeStatus: 'dead', deadFor: 600 })],
  }];

  const cycle = makeCycle(chunks, ['node-1', 'node-2', 'node-4', 'node-5']); // node-3 is dead
  const s = await cycle.run();

  assert.equal(s.copied, 1, JSON.stringify(cycle.logs));
  assert.deepEqual(cycle.recorded, [['c5', 'node-4']]); // never the dead node-3
  assert.deepEqual(await readFile(chunkFile('node-4', hash)), data);
});

await test('a node that died RECENTLY is given time: nothing is copied yet', async () => {
  const data = bytesFor('foxtrot');
  const hash = sha(data);
  await seed('node-1', hash, data);
  await seed('node-2', hash, data);
  const chunks = [{
    chunkId: 'c6', index: 0, hash, size: data.length,
    copies: [copyRow('node-1'), copyRow('node-2'), copyRow('node-3', { nodeStatus: 'dead', deadFor: 20 })],
  }];

  const cycle = makeCycle(chunks, ['node-1', 'node-2', 'node-4', 'node-5']);
  const s = await cycle.run();

  assert.equal(s.copied, 0);
  assert.deepEqual(cycle.recorded, []);
  assert.equal(await has('node-4', hash), false);
});

await test('repeating a repair that already happened is harmless', async () => {
  const data = bytesFor('golf');
  const hash = sha(data);
  await seed('node-1', hash, data);
  await seed('node-2', hash, data);
  await seed('node-3', hash, data); // the copy from a previous pass is already there
  const chunks = [{ chunkId: 'c7', index: 0, hash, size: data.length, copies: [copyRow('node-1'), copyRow('node-2')] }];

  const cycle = makeCycle(chunks, ['node-1', 'node-2', 'node-3', 'node-4', 'node-5']);
  const s = await cycle.run();

  assert.equal(s.copied, 1); // the node says "already have it" with a valid receipt
  assert.deepEqual(await readFile(chunkFile('node-3', hash)), data);
});

await test('a target that stopped answering is avoided next pass, and repair succeeds on another node', async () => {
  const data = bytesFor('hotel');
  const hash = sha(data);
  await seed('node-1', hash, data);
  await seed('node-2', hash, data);
  const chunks = [{ chunkId: 'c8', index: 0, hash, size: data.length, copies: [copyRow('node-1'), copyRow('node-2')] }];

  // node-3 is "alive" in the database, but nothing is listening on its address (it just died)
  const alive = ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'].map((id) => ({
    id,
    address: id === 'node-3' ? 'http://localhost:1' : nodes[id].address,
  }));
  const recorded = [];
  const logs = [];
  const loop = startRepairLoop({
    findCandidates: async () => chunks,
    getAliveNodes: async () => alive,
    makePlacement: () => () => ['node-3', 'node-4', 'node-5'], // ring prefers the dead node first
    copyChunk: (args) => copyChunk(args, SECRET, 5000),
    verifyReceipt: (receipt, h, node) => verifyTicket(receipt, SECRET, { op: 'stored', hash: h, node }).ok,
    recordCopy: async (chunkId, nodeId) => recorded.push([chunkId, nodeId]),
    replicas: 3,
    graceSeconds: 60,
    intervalMs: 1e9,
    log: (m) => logs.push(m),
  });

  const first = await loop.tick();
  assert.equal(first.copied, 0);
  assert.deepEqual(first.unreachableTargets, ['node-3']);
  assert.equal(logs.filter((l) => l.includes('node-3') && l.includes('failed')).length, 1, 'only one wasted attempt');

  const second = await loop.tick();
  assert.equal(second.copied, 1, JSON.stringify(logs));
  assert.deepEqual(recorded, [['c8', 'node-4']]);
  assert.deepEqual(await readFile(chunkFile('node-4', hash)), data);
  loop.stop();
});

for (const n of Object.values(nodes)) n.server.close();
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);