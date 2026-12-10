import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test, done } from '@dfs/common/testing';
import { createChunkStore } from '../src/chunkStore.js';

console.log('\nChunk store tests\n');

const sha = (b) => createHash('sha256').update(b).digest('hex');
const dataDir = await mkdtemp(path.join(tmpdir(), 'chunkstore-test-'));
const store = createChunkStore({ dataDir, maxChunkBytes: 1024, fsync: false });
const tmpFiles = () => readdir(path.join(dataDir, 'tmp')).catch(() => []);

test('writes a chunk into its sharded path', async () => {
  const data = Buffer.from('hello chunk');
  const h = sha(data);
  assert.deepEqual(await store.write(h, Readable.from([data])), { size: data.length });
  assert.equal(store.pathFor(h), path.join(dataDir, h.slice(0, 2), h.slice(2, 4), h));
  assert.deepEqual(await readFile(store.pathFor(h)), data);
  assert.equal(await store.has(h), true);
  assert.equal(await store.sizeOf(h), data.length);
  assert.deepEqual(await tmpFiles(), []);
});

test('rejects bytes that do not match the hash and leaves nothing behind', async () => {
  const claimed = sha(Buffer.from('what the client promised'));
  await assert.rejects(store.write(claimed, Readable.from([Buffer.from('something else')])), (err) => {
    assert.equal(err.code, 'HASH_MISMATCH');
    assert.equal(err.actual, sha(Buffer.from('something else')));
    return true;
  });
  assert.equal(await store.has(claimed), false);
  assert.deepEqual(await tmpFiles(), []);
});

test('stops a chunk that is too large', async () => {
  const big = Buffer.alloc(2000, 1);
  await assert.rejects(store.write(sha(big), Readable.from([big])), { code: 'TOO_LARGE' });
  assert.deepEqual(await tmpFiles(), []);
});

test('a missing chunk: has() false, sizeOf() null', async () => {
  assert.equal(await store.has('f'.repeat(64)), false);
  assert.equal(await store.sizeOf('f'.repeat(64)), null);
});

test('usage counts stored chunks and ignores tmp and stray files', async () => {
  await mkdir(path.join(dataDir, 'tmp'), { recursive: true });
  await writeFile(path.join(dataDir, 'tmp', 'x.tmp'), 'partial');
  await writeFile(path.join(dataDir, 'notes.txt'), 'not a chunk');
  const u = await store.usage();
  assert.equal(u.chunks, 1);
  assert.equal(u.bytes, Buffer.from('hello chunk').length);
});

test('resetTmp empties the tmp folder', async () => {
  await store.resetTmp();
  assert.deepEqual(await tmpFiles(), []);
});

await done();
