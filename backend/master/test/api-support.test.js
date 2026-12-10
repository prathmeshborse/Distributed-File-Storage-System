// Tests for the pieces behind the read-only API: config validation, the event log,
// and the replica-map and node views.
import assert from 'node:assert/strict';
import { test, done } from '@dfs/common/testing';
import { loadConfig } from '../src/config.js';
import { createEventLog } from '../src/services/eventLog.js';
import { buildReplicaMap, summarizeNodes } from '../src/domain/views.js';

console.log('\nAPI support tests\n');

// ---------- config ----------

test('default config: 3 replicas, quorum 2', () => {
  const c = loadConfig({});
  assert.equal(c.replicas, 3);
  assert.equal(c.writeQuorum, 2);
  assert.equal(c.port, 3000);
  assert.equal(Object.isFrozen(c), true);
});

test('config refuses a write quorum larger than the replica count', () => {
  assert.throws(
    () => loadConfig({ REPLICAS: '2', WRITE_QUORUM: '3' }),
    /WRITE_QUORUM \(3\) cannot be larger/
  );
});

test('config refuses more replicas than nodes', () => {
  assert.throws(() => loadConfig({ REPLICAS: '6' }), /REPLICAS must be/);
});

test('config refuses a too-short secret and non-numbers', () => {
  assert.throws(() => loadConfig({ TICKET_SECRET: 'abc' }), /TICKET_SECRET/);
  assert.throws(() => loadConfig({ MONITOR_INTERVAL_MS: 'fast' }), /MONITOR_INTERVAL_MS/);
});

// ---------- event log ----------

test('events get increasing ids and come back oldest first', () => {
  const log = createEventLog({ now: () => 0 });
  log.add('node.dead', { nodeId: 'node-1' });
  log.add('node.alive', { nodeId: 'node-1' });
  const r = log.since(0);
  assert.equal(r.latestId, 2);
  assert.deepEqual(
    r.events.map((e) => [e.id, e.type, e.nodeId]),
    [
      [1, 'node.dead', 'node-1'],
      [2, 'node.alive', 'node-1'],
    ]
  );
  assert.equal(r.events[0].at, '1970-01-01T00:00:00.000Z');
});

test('since(after) returns only newer events, and nothing when up to date', () => {
  const log = createEventLog();
  for (let i = 0; i < 5; i++) log.add('x');
  assert.deepEqual(
    log.since(3).events.map((e) => e.id),
    [4, 5]
  );
  assert.deepEqual(log.since(5).events, []);
});

test('an id from before a Master restart returns everything', () => {
  const log = createEventLog();
  log.add('x');
  assert.deepEqual(
    log.since(999).events.map((e) => e.id),
    [1]
  );
  assert.equal(typeof log.bootId, 'string');
});

test('only the newest `size` events are kept, and limit caps a reply', () => {
  const log = createEventLog({ size: 3 });
  for (let i = 0; i < 10; i++) log.add('x');
  assert.deepEqual(
    log.since(0).events.map((e) => e.id),
    [8, 9, 10]
  );
  assert.deepEqual(
    log.since(0, 2).events.map((e) => e.id),
    [8, 9]
  );
});

// ---------- replica map ----------

const row = (index, node, location = 'committed', nodeStatus = 'alive') => ({
  chunk_id: `c${index}`,
  chunk_index: String(index), // Postgres returns some numbers as strings
  chunk_hash: String(index).repeat(64).slice(0, 64),
  size: '100',
  node_id: node,
  location_status: node ? location : null,
  node_status: node ? nodeStatus : null,
});

test('replica map groups copies per chunk and counts healthy ones', () => {
  const chunks = buildReplicaMap(
    [
      row(0, 'node-2'),
      row(0, 'node-10'),
      row(0, 'node-1'),
      row(1, 'node-1'),
      row(1, 'node-3', 'committed', 'dead'),
    ],
    3
  );
  assert.equal(chunks.length, 2);
  assert.deepEqual(
    chunks[0].copies.map((c) => c.node),
    ['node-1', 'node-2', 'node-10']
  ); // numeric order
  assert.equal(chunks[0].healthyCopies, 3);
  assert.equal(chunks[0].state, 'healthy');
  assert.equal(chunks[1].healthyCopies, 1);
  assert.equal(chunks[1].state, 'under-replicated');
  assert.equal(chunks[0].size, 100);
});

test('pending copies do not count, and a chunk with no copy is unavailable', () => {
  const chunks = buildReplicaMap([row(0, 'node-1', 'pending'), row(1, null)], 3);
  assert.equal(chunks[0].healthyCopies, 0);
  assert.equal(chunks[0].state, 'unavailable');
  assert.deepEqual(chunks[1].copies, []);
  assert.equal(chunks[1].state, 'unavailable');
});

// ---------- node summary ----------

const nodeRow = (id, status = 'alive') => ({
  id,
  address: `http://${id}`,
  status,
  status_changed_at: new Date(0),
  last_heartbeat: null,
});

test('node summary joins status, live heartbeat and usage', () => {
  const nodes = summarizeNodes(
    [nodeRow('node-1'), nodeRow('node-2', 'dead')],
    [{ node_id: 'node-1', committed_chunks: '4', committed_bytes: '400', pending_chunks: '1' }],
    new Map([['node-1', { at: 5000, freeBytes: 123 }]])
  );
  assert.equal(nodes[0].chunksStored, 4);
  assert.equal(nodes[0].bytesStored, 400);
  assert.equal(nodes[0].pendingChunks, 1);
  assert.deepEqual(nodes[0].heartbeat, {
    live: true,
    lastBeatAt: '1970-01-01T00:00:05.000Z',
    freeBytes: 123,
  });
  assert.equal(nodes[1].status, 'dead');
  assert.equal(nodes[1].heartbeat.live, false);
  assert.equal(nodes[1].chunksStored, 0);
  assert.equal(nodes[1].lastCameAliveAt, null);
});

test('node summary reports heartbeats as unknown when Redis cannot be read', () => {
  const [n] = summarizeNodes([nodeRow('node-1')], [], null);
  assert.equal(n.heartbeat.live, null);
});

await done();
