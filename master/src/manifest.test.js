import assert from 'node:assert/strict';
import { verifyTicket } from './tickets/ticket.js';
import { buildManifest } from './manifest.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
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
const H0 = 'a'.repeat(64);
const H1 = 'b'.repeat(64);
const H2 = 'c'.repeat(64);
const file = { id: 'file-1', filename: 'movie.mp4', total_size: '10001234' }; // BIGINT arrives as a string

const row = (index, hash, size, node, address) => ({
  chunk_index: index,
  chunk_hash: hash,
  size,
  node_id: node,
  address,
});

console.log('\nManifest tests\n');

test('groups rows into chunks, in index order, even if rows arrive shuffled', () => {
  const rows = [
    row(1, H1, 5000000, 'node-2', 'http://localhost:4002'),
    row(0, H0, 5000000, 'node-1', 'http://localhost:4001'),
    row(0, H0, 5000000, 'node-3', 'http://localhost:4003'),
  ];
  const m = buildManifest({ file, rows, secret: SECRET, now: T0 });
  assert.deepEqual(m.chunks.map((c) => c.index), [0, 1]);
  assert.equal(m.chunks[0].targets.length, 2);
  assert.equal(m.chunks[1].targets.length, 1);
});

test('file info is carried over and BIGINT strings become numbers', () => {
  const m = buildManifest({ file, rows: [row(0, H0, 5, 'node-1', 'http://x')], secret: SECRET, now: T0 });
  assert.equal(m.fileId, 'file-1');
  assert.equal(m.filename, 'movie.mp4');
  assert.equal(m.totalSize, 10001234);
  assert.equal(typeof m.chunks[0].size, 'number');
});

test('each target URL points at the node and the chunk hash', () => {
  const m = buildManifest({ file, rows: [row(0, H0, 5, 'node-3', 'http://localhost:4003')], secret: SECRET, now: T0 });
  assert.equal(m.chunks[0].targets[0].url, `http://localhost:4003/chunks/${H0}`);
  assert.equal(m.chunks[0].targets[0].node, 'node-3');
});

test('tickets are valid GET tickets for exactly that chunk and node', () => {
  const m = buildManifest({ file, rows: [row(0, H0, 5, 'node-3', 'http://x')], secret: SECRET, now: T0 });
  const t = m.chunks[0].targets[0].ticket;
  assert.equal(verifyTicket(t, SECRET, { op: 'get', hash: H0, node: 'node-3' }, T0 + 1000).ok, true);
  assert.equal(verifyTicket(t, SECRET, { op: 'put', hash: H0, node: 'node-3' }, T0).reason, 'wrong operation');
  assert.equal(verifyTicket(t, SECRET, { op: 'get', hash: H1, node: 'node-3' }, T0).reason, 'wrong chunk');
  assert.equal(verifyTicket(t, SECRET, { op: 'get', hash: H0, node: 'node-1' }, T0).reason, 'wrong node');
});

test('tickets expire after the TTL', () => {
  const m = buildManifest({ file, rows: [row(0, H0, 5, 'node-1', 'http://x')], secret: SECRET, ttlSeconds: 60, now: T0 });
  const t = m.chunks[0].targets[0].ticket;
  assert.equal(verifyTicket(t, SECRET, { op: 'get', hash: H0, node: 'node-1' }, T0 + 30 * 1000).ok, true);
  assert.equal(verifyTicket(t, SECRET, { op: 'get', hash: H0, node: 'node-1' }, T0 + 61 * 1000).reason, 'expired');
});

test('a chunk with no usable copy appears with an empty target list', () => {
  const rows = [
    row(0, H0, 5, 'node-1', 'http://localhost:4001'),
    row(1, H1, 5, null, null), // every copy is on a dead node
  ];
  const m = buildManifest({ file, rows, secret: SECRET, now: T0 });
  assert.equal(m.chunks.length, 2);
  assert.deepEqual(m.chunks[1].targets, []);
});

test('null rows next to real rows for the same chunk are ignored', () => {
  const rows = [
    row(0, H0, 5, 'node-1', 'http://localhost:4001'),
    row(0, H0, 5, null, null), // a second copy on a dead node
  ];
  const m = buildManifest({ file, rows, secret: SECRET, now: T0 });
  assert.equal(m.chunks.length, 1);
  assert.equal(m.chunks[0].targets.length, 1);
});

test('chunk_index arriving as a string still sorts numerically', () => {
  const rows = [row('10', H2, 5, 'node-1', 'http://x'), row('2', H1, 5, 'node-1', 'http://x')];
  const m = buildManifest({ file, rows, secret: SECRET, now: T0 });
  assert.deepEqual(m.chunks.map((c) => c.index), [2, 10]);
});

// ---------- replica rotation (spreads reads across nodes) ----------
const threeCopies = (index, hash) => [
  row(index, hash, 5, 'node-1', 'http://localhost:4001'),
  row(index, hash, 5, 'node-2', 'http://localhost:4002'),
  row(index, hash, 5, 'node-3', 'http://localhost:4003'),
];
const hashFor = (i) => String(i % 10).repeat(64);

test('rotation: a different replica comes first for consecutive chunks', () => {
  const rows = [0, 1, 2, 3, 4, 5].flatMap((i) => threeCopies(i, hashFor(i)));
  const m = buildManifest({ file, rows, secret: SECRET, now: T0 });
  assert.deepEqual(
    m.chunks.map((c) => c.targets[0].node),
    ['node-1', 'node-2', 'node-3', 'node-1', 'node-2', 'node-3']
  );
});

test('rotation: every replica is still in the list (failover is intact)', () => {
  const rows = [0, 1, 2].flatMap((i) => threeCopies(i, hashFor(i)));
  const m = buildManifest({ file, rows, secret: SECRET, now: T0 });
  for (const c of m.chunks) {
    assert.deepEqual(c.targets.map((t) => t.node).sort(), ['node-1', 'node-2', 'node-3']);
  }
});

test('rotation: the order after the first replica follows around the list', () => {
  const rows = threeCopies(1, hashFor(1));
  const m = buildManifest({ file, rows, secret: SECRET, now: T0 });
  assert.deepEqual(m.chunks[0].targets.map((t) => t.node), ['node-2', 'node-3', 'node-1']);
});

test('rotation: a single replica is left alone', () => {
  const m = buildManifest({ file, rows: [row(5, H0, 5, 'node-4', 'http://x')], secret: SECRET, now: T0 });
  assert.deepEqual(m.chunks[0].targets.map((t) => t.node), ['node-4']);
});

test('rotation: tickets still match the node they are attached to', () => {
  const rows = [0, 1, 2].flatMap((i) => threeCopies(i, hashFor(i)));
  const m = buildManifest({ file, rows, secret: SECRET, now: T0 });
  for (const c of m.chunks) {
    for (const t of c.targets) {
      assert.equal(verifyTicket(t.ticket, SECRET, { op: 'get', hash: c.hash, node: t.node }, T0).ok, true);
    }
  }
});

test('rotation: with fewer copies it rotates over what is available', () => {
  const rows = [
    row(1, H1, 5, 'node-2', 'http://x'),
    row(1, H1, 5, 'node-4', 'http://x'),
  ];
  const m = buildManifest({ file, rows, secret: SECRET, now: T0 });
  assert.deepEqual(m.chunks[0].targets.map((t) => t.node), ['node-4', 'node-2']); // 1 % 2 = 1
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);