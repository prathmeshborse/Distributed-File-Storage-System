// The upload and download engines against a fake Master and fake nodes over real HTTP.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { test, done } from '@dfs/common/testing';
import { uploadFile, downloadFile, UploadError, DownloadError, describeFetchError } from '../src/index.js';
import { memorySource, memorySink, randomBytes } from '../src/memory.js';

console.log('\nUpload/download engine tests\n');

const sha = (b) => createHash('sha256').update(b).digest('hex');
const readBody = (req) =>
  new Promise((resolve) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts)));
  });
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};
const listen = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, r));
  return { server, url: `http://localhost:${server.address().port}` };
};

// Three fake nodes. `mode` per node: 'ok' | 'down' (500) | 'corrupt' (serves wrong bytes).
// flaky[id] > 0: the next that-many requests to that node fail with 503, then it recovers.
const stored = { a: new Map(), b: new Map(), c: new Map() };
const mode = { a: 'ok', b: 'ok', c: 'ok' };
const flaky = { a: 0, b: 0, c: 0 };
const nodes = {};
for (const id of ['a', 'b', 'c']) {
  nodes[id] = await listen(async (req, res) => {
    const hash = req.url.split('/').pop();
    if (flaky[id] > 0) {
      flaky[id]--;
      req.resume();
      return json(res, 503, { error: 'hiccup' });
    }
    if (mode[id] === 'down') {
      req.resume();
      return json(res, 500, { error: 'down' });
    }
    if (req.method === 'POST') {
      const data = await readBody(req);
      if (sha(data) !== hash) return json(res, 400, { error: 'hash mismatch' });
      stored[id].set(hash, data);
      return json(res, 201, { receipt: `receipt-${id}-${hash.slice(0, 6)}` });
    }
    const data = stored[id].get(hash);
    if (!data) return json(res, 404, {});
    res.end(mode[id] === 'corrupt' ? Buffer.alloc(data.length, 7) : data);
  });
}

// A fake Master: every chunk goes to a, b and c; complete needs 2 receipts per chunk.
let lastComplete = null;
let planChunks = [];
const master = await listen(async (req, res) => {
  const body = JSON.parse((await readBody(req)).toString() || '{}');
  if (req.url === '/api/files/upload-init') {
    planChunks = body.chunks;
    return json(res, 201, {
      fileId: 'f1',
      replicas: 3,
      writeQuorum: 2,
      chunks: body.chunks.map((c) => ({
        ...c,
        targets: ['a', 'b', 'c'].map((n) => ({
          node: n,
          url: `${nodes[n].url}/chunks/${c.hash}`,
          ticket: 't',
        })),
      })),
    });
  }
  if (req.url === '/api/files/f1/complete') {
    lastComplete = body;
    const failed = body.chunks.filter((c) => c.confirmations.length < 2);
    if (failed.length) return json(res, 409, { error: 'write quorum not met', failedChunks: failed });
    const under = body.chunks.filter((c) => c.confirmations.length < 3).length;
    return json(res, 200, { underReplicatedChunks: under, chunks: [] });
  }
  if (req.url === '/api/files/f1/manifest') {
    return json(res, 200, {
      filename: 'x.bin',
      totalSize: planChunks.reduce((s, c) => s + c.size, 0),
      chunks: planChunks.map((c) => ({
        ...c,
        targets: ['a', 'b', 'c'].map((n) => ({
          node: n,
          url: `${nodes[n].url}/chunks/${c.hash}`,
          ticket: 't',
        })),
      })),
    });
  }
  json(res, 404, {});
});

const bytes = randomBytes(2500);
const upload = (extra = {}) =>
  uploadFile({ masterUrl: master.url, source: memorySource('x.bin', bytes), chunkSize: 1000, ...extra });

test('uploads every chunk to every node and reports events in order', async () => {
  const events = [];
  const r = await upload({ onEvent: (e) => events.push(e) });
  assert.equal(r.fileId, 'f1');
  assert.equal(r.chunks, 3);
  assert.equal(r.failedTargets, 0);
  assert.equal(r.underReplicatedChunks, 0);
  assert.equal(stored.a.size, 3);

  const types = events.map((e) => e.type);
  assert.equal(types[0], 'hashing');
  assert.ok(types.indexOf('planned') < types.indexOf('replica-start'));
  assert.equal(types.filter((t) => t === 'replica-stored').length, 9);
  assert.equal(types.filter((t) => t === 'chunk-done').length, 3);
  assert.deepEqual(types.slice(-2), ['completing', 'complete']);
  assert.deepEqual(events.find((e) => e.type === 'planned').chunks[0].nodes, ['a', 'b', 'c']);
});

test('one node down: its copies fail, the upload still meets the quorum', async () => {
  mode.b = 'down';
  const events = [];
  try {
    const r = await upload({ onEvent: (e) => events.push(e), maxAttempts: 1 });
    assert.equal(r.failedTargets, 3);
    assert.equal(r.underReplicatedChunks, 3);
    assert.deepEqual(
      events.filter((e) => e.type === 'replica-failed').map((e) => e.node),
      ['b', 'b', 'b']
    );
    assert.deepEqual(
      lastComplete.chunks[0].confirmations.map((c) => c.node),
      ['a', 'c']
    );
  } finally {
    mode.b = 'ok';
  }
});

test('two nodes down: complete is rejected and UploadError carries the details', async () => {
  mode.b = 'down';
  mode.c = 'down';
  const events = [];
  try {
    await assert.rejects(upload({ onEvent: (e) => events.push(e), maxAttempts: 1 }), (err) => {
      assert.ok(err instanceof UploadError);
      assert.equal(err.stage, 'complete');
      assert.equal(err.status, 409);
      return true;
    });
    assert.equal(events.at(-1).type, 'complete-rejected');
  } finally {
    mode.b = 'ok';
    mode.c = 'ok';
  }
});

test('a brief hiccup is retried after a pause, so the copy still lands', async () => {
  flaky.c = 2; // two failures, then fine: the third attempt succeeds
  const events = [];
  const r = await upload({ onEvent: (e) => events.push(e), retryDelayMs: 20, streams: 1 });
  assert.equal(r.failedTargets, 0);
  assert.equal(r.underReplicatedChunks, 0);
  assert.equal(events.filter((e) => e.type === 'replica-failed').length, 0);
});

test('a node that keeps failing is reported with its error after all attempts', async () => {
  mode.c = 'down';
  const events = [];
  try {
    const r = await upload({ onEvent: (e) => events.push(e), retryDelayMs: 5 });
    const failed = events.filter((e) => e.type === 'replica-failed');
    assert.equal(failed.length, 3);
    assert.equal(failed[0].attempts, 3);
    assert.match(failed[0].error, /HTTP 500 down/);
    assert.deepEqual(Object.keys(r.failureReasons), ['c: HTTP 500 down']);
  } finally {
    mode.c = 'ok';
  }
});

test('describeFetchError finds the real network error', () => {
  assert.equal(
    describeFetchError({ message: 'fetch failed', cause: { code: 'ECONNREFUSED' } }),
    'ECONNREFUSED'
  );
  const both = { message: 'fetch failed', cause: { errors: [{ code: 'ETIMEDOUT' }, { code: 'ETIMEDOUT' }] } };
  assert.equal(describeFetchError(both), 'ETIMEDOUT');
  assert.equal(describeFetchError(new Error('boom')), 'boom');
});

test('slow motion waits before each chunk', async () => {
  const t = Date.now();
  await upload({ chunkDelayMs: 60, streams: 1 });
  assert.ok(Date.now() - t >= 170, `took ${Date.now() - t} ms`);
});

test('an empty file is refused before contacting the Master', async () => {
  await assert.rejects(
    uploadFile({ masterUrl: master.url, source: memorySource('e', new Uint8Array(0)) }),
    /file is empty/
  );
});

test('download verifies every chunk and fails over past a corrupt replica', async () => {
  await upload();
  mode.a = 'corrupt';
  const failovers = [];
  try {
    const r = await downloadFile({
      masterUrl: master.url,
      fileId: 'f1',
      sink: memorySink(bytes.length),
      onEvent: (e) => e.type === 'failover' && failovers.push(e),
    });
    assert.deepEqual(Buffer.from(r.output), Buffer.from(bytes));
    assert.ok(r.corruptReplicas > 0);
    assert.ok(failovers.every((f) => f.node === 'a' && f.reason === 'corrupt data'));
  } finally {
    mode.a = 'ok';
  }
});

test('download is all or nothing when a chunk has no good replica', async () => {
  mode.a = mode.b = mode.c = 'down';
  let aborted = false;
  const sink = { ...memorySink(bytes.length), abort: async () => (aborted = true) };
  try {
    await assert.rejects(
      downloadFile({ masterUrl: master.url, fileId: 'f1', sink }),
      (err) => err instanceof DownloadError && /could not be fetched/.test(err.message)
    );
    assert.equal(aborted, true);
  } finally {
    mode.a = mode.b = mode.c = 'ok';
  }
});

await done();
master.server.close();
for (const n of Object.values(nodes)) n.server.close();
