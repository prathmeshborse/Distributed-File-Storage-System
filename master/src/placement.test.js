import assert from 'node:assert/strict';
import { buildRing, validateUploadBody, planUpload } from './placement.js';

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

const H = (ch) => ch.repeat(64);
const goodBody = () => ({
  filename: 'movie.mp4',
  chunks: [
    { index: 0, hash: H('a'), size: 5000000 },
    { index: 1, hash: H('b'), size: 5000000 },
    { index: 2, hash: H('c'), size: 1234 },
  ],
});
const fiveNodes = ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'].map((id) => ({ id }));

console.log('\nPlacement and validation tests\n');

test('a correct body is accepted and the total size is summed', () => {
  const r = validateUploadBody(goodBody());
  assert.equal(r.ok, true);
  assert.equal(r.value.totalSize, 10001234);
  assert.equal(r.value.chunks.length, 3);
});

test('missing or empty filename is rejected', () => {
  for (const filename of [undefined, '', '   ', 42]) {
    assert.equal(validateUploadBody({ ...goodBody(), filename }).ok, false);
  }
});

test('empty or missing chunks are rejected', () => {
  assert.equal(validateUploadBody({ filename: 'x', chunks: [] }).ok, false);
  assert.equal(validateUploadBody({ filename: 'x' }).ok, false);
});

test('a non-object body is rejected', () => {
  for (const b of [null, undefined, 'text', 5]) {
    assert.equal(validateUploadBody(b).ok, false);
  }
});

test('out-of-order or skipped chunk indexes are rejected', () => {
  const b = goodBody();
  b.chunks[1].index = 5;
  assert.equal(validateUploadBody(b).ok, false);
});

test('a bad hash is rejected (wrong length, uppercase, non-hex)', () => {
  for (const hash of ['abc', H('A'), H('g'), undefined, 123]) {
    const b = goodBody();
    b.chunks[0].hash = hash;
    assert.equal(validateUploadBody(b).ok, false, `hash ${String(hash)}`);
  }
});

test('a bad size is rejected (zero, negative, decimal, huge, text)', () => {
  for (const size of [0, -5, 1.5, 9 * 1024 * 1024, '100']) {
    const b = goodBody();
    b.chunks[0].size = size;
    assert.equal(validateUploadBody(b).ok, false, `size ${String(size)}`);
  }
});

test('too many chunks are rejected', () => {
  const chunks = Array.from({ length: 2001 }, (_, i) => ({ index: i, hash: H('a'), size: 1 }));
  assert.equal(validateUploadBody({ filename: 'x', chunks }).ok, false);
});

test('extra fields from the client are dropped', () => {
  const b = goodBody();
  b.chunks[0].evil = 'payload';
  const r = validateUploadBody(b);
  assert.deepEqual(Object.keys(r.value.chunks[0]).sort(), ['hash', 'index', 'size']);
});

test('planUpload gives every chunk 3 DISTINCT nodes', () => {
  const ring = buildRing(fiveNodes);
  const chunks = validateUploadBody(goodBody()).value.chunks;
  const plan = planUpload(ring, chunks, 3);
  assert.equal(plan.ok, true);
  for (const c of plan.chunks) {
    assert.equal(c.nodes.length, 3);
    assert.equal(new Set(c.nodes).size, 3);
  }
});

test('planUpload is deterministic for the same chunks', () => {
  const ring = buildRing(fiveNodes);
  const chunks = validateUploadBody(goodBody()).value.chunks;
  assert.deepEqual(planUpload(ring, chunks, 3), planUpload(ring, chunks, 3));
});

test('planUpload fails when fewer alive nodes than replicas', () => {
  const ring = buildRing(fiveNodes.slice(0, 2));
  const chunks = validateUploadBody(goodBody()).value.chunks;
  const plan = planUpload(ring, chunks, 3);
  assert.equal(plan.ok, false);
  assert.match(plan.error, /2 alive node/);
});

test('planUpload fails on an empty cluster', () => {
  const plan = planUpload(buildRing([]), validateUploadBody(goodBody()).value.chunks, 3);
  assert.equal(plan.ok, false);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);