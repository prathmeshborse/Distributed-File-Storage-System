import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { signTicket, verifyTicket } from './ticket.js';
import { createReplicateHandler } from './replicate.js';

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
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const readBody = (req) =>
  new Promise((resolve) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts)));
  });

// ----- a fake SOURCE node: serves chunks, checks GET tickets like the real one -----
const chunks = new Map(); // hash -> bytes
let sourceMode = 'normal'; // normal | corrupt | notfound
const source = http.createServer((req, res) => {
  const m = req.url.match(/^\/chunks\/([a-f0-9]{64})$/);
  const token = (req.headers.authorization || '').split(' ')[1];
  const check = m && verifyTicket(token, SECRET, { op: 'get', hash: m[1], node: 'node-9' });
  if (!check || !check.ok) {
    res.writeHead(401);
    return res.end();
  }
  const data = chunks.get(m[1]);
  if (sourceMode === 'notfound' || !data) {
    res.writeHead(404);
    return res.end();
  }
  const out = Buffer.from(data);
  if (sourceMode === 'corrupt') out[0] ^= 0xff;
  res.writeHead(200, { 'Content-Length': out.length });
  res.end(out);
});
await new Promise((r) => source.listen(0, r));
const sourcePort = source.address().port;

// ----- the TARGET node: the real handler behind a thin Express-like shim -----
const dataDir = await mkdtemp(path.join(tmpdir(), 'replicate-test-'));
const handler = createReplicateHandler({ dataDir, nodeId: 'node-2', secret: SECRET, maxChunkBytes: 1024 * 1024 });
const target = http.createServer(async (req, res) => {
  const m = req.url.match(/^\/replicate\/([^/]+)$/);
  const raw = (await readBody(req)).toString();
  req.params = { hash: m[1] };
  try {
    req.body = raw ? JSON.parse(raw) : undefined;
  } catch {
    req.body = undefined;
  }
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (obj) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(obj));
  };
  await handler(req, res);
});
await new Promise((r) => target.listen(0, r));
const targetPort = target.address().port;

const finalPath = (hash) => path.join(dataDir, hash.slice(0, 2), hash.slice(2, 4), hash);
const fileExists = (p) => stat(p).then(() => true, () => false);
const tmpLeftovers = () => readdir(path.join(dataDir, 'tmp')).catch(() => []);

// Call the target like the Master would.
async function callReplicate({ hash, ticket, sourceUrl, sourceTicket, body }) {
  const res = await fetch(`http://localhost:${targetPort}/replicate/${hash}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(ticket ? { Authorization: `Bearer ${ticket}` } : {}) },
    body: body ?? JSON.stringify({ sourceUrl, sourceTicket }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

// Make a chunk that exists on the source node, with tickets for it.
function setup(text) {
  const data = Buffer.from(text);
  const hash = sha(data);
  chunks.set(hash, data);
  return {
    data,
    hash,
    ticket: signTicket({ op: 'replicate', hash, node: 'node-2' }, SECRET, 120),
    sourceUrl: `http://localhost:${sourcePort}/chunks/${hash}`,
    sourceTicket: signTicket({ op: 'get', hash, node: 'node-9' }, SECRET, 120),
  };
}

console.log('\nReplicate endpoint tests\n');

await test('copies a chunk from the source, stores it, and returns a valid receipt', async () => {
  sourceMode = 'normal';
  const c = setup('hello replication');
  const r = await callReplicate(c);
  assert.equal(r.status, 201);
  assert.equal(r.body.stored, c.hash);
  assert.deepEqual(await readFile(finalPath(c.hash)), c.data);
  assert.equal(verifyTicket(r.body.receipt, SECRET, { op: 'stored', hash: c.hash, node: 'node-2' }).ok, true);
});

await test('a big-ish chunk (700 KB) is copied byte for byte', async () => {
  const big = Buffer.alloc(700 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) % 251;
  const hash = sha(big);
  chunks.set(hash, big);
  const r = await callReplicate({
    hash,
    ticket: signTicket({ op: 'replicate', hash, node: 'node-2' }, SECRET, 120),
    sourceUrl: `http://localhost:${sourcePort}/chunks/${hash}`,
    sourceTicket: signTicket({ op: 'get', hash, node: 'node-9' }, SECRET, 120),
  });
  assert.equal(r.status, 201);
  assert.deepEqual(await readFile(finalPath(hash)), big);
});

await test('a request with no ticket is rejected and stores nothing', async () => {
  const c = setup('no ticket');
  const r = await callReplicate({ ...c, ticket: undefined });
  assert.equal(r.status, 401);
  assert.equal(await fileExists(finalPath(c.hash)), false);
});

await test('an upload ticket cannot be used to replicate', async () => {
  const c = setup('wrong operation');
  const put = signTicket({ op: 'put', hash: c.hash, node: 'node-2' }, SECRET, 120);
  const r = await callReplicate({ ...c, ticket: put });
  assert.equal(r.status, 401);
  assert.match(r.body.error, /wrong operation/);
});

await test('a ticket for another chunk or another node is rejected', async () => {
  const c = setup('scope check');
  const otherChunk = signTicket({ op: 'replicate', hash: 'a'.repeat(64), node: 'node-2' }, SECRET, 120);
  const otherNode = signTicket({ op: 'replicate', hash: c.hash, node: 'node-3' }, SECRET, 120);
  assert.match((await callReplicate({ ...c, ticket: otherChunk })).body.error, /wrong chunk/);
  assert.match((await callReplicate({ ...c, ticket: otherNode })).body.error, /wrong node/);
  assert.equal(await fileExists(finalPath(c.hash)), false);
});

await test('data that does not match the hash is refused, and nothing is left behind', async () => {
  const c = setup('about to be corrupted');
  sourceMode = 'corrupt';
  const r = await callReplicate(c);
  sourceMode = 'normal';
  assert.equal(r.status, 502);
  assert.match(r.body.error, /does not match/);
  assert.equal(await fileExists(finalPath(c.hash)), false);
  assert.deepEqual(await tmpLeftovers(), []);
});

await test('a source that answers 404 gives a clear error', async () => {
  const c = setup('source lost it');
  sourceMode = 'notfound';
  const r = await callReplicate(c);
  sourceMode = 'normal';
  assert.equal(r.status, 502);
  assert.match(r.body.error, /HTTP 404/);
  assert.equal(await fileExists(finalPath(c.hash)), false);
});

await test('a source ticket the source rejects gives a clear error', async () => {
  const c = setup('bad source ticket');
  const r = await callReplicate({ ...c, sourceTicket: 'fake.fake' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /HTTP 401/);
});

await test('an unreachable source gives a clear error', async () => {
  const c = setup('source is down');
  const r = await callReplicate({ ...c, sourceUrl: `http://localhost:1/chunks/${c.hash}` });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /could not reach the source/);
  assert.deepEqual(await tmpLeftovers(), []);
});

await test('a chunk that is already stored is acknowledged without contacting the source', async () => {
  const c = setup('already here');
  assert.equal((await callReplicate(c)).status, 201);
  const again = await callReplicate({ ...c, sourceUrl: `http://localhost:1/chunks/${c.hash}` }); // dead source
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyExisted, true);
  assert.equal(verifyTicket(again.body.receipt, SECRET, { op: 'stored', hash: c.hash, node: 'node-2' }).ok, true);
});

await test('a chunk bigger than the limit is refused and cleaned up', async () => {
  const huge = Buffer.alloc(1024 * 1024 + 10, 7);
  const hash = sha(huge);
  chunks.set(hash, huge);
  const r = await callReplicate({
    hash,
    ticket: signTicket({ op: 'replicate', hash, node: 'node-2' }, SECRET, 120),
    sourceUrl: `http://localhost:${sourcePort}/chunks/${hash}`,
    sourceTicket: signTicket({ op: 'get', hash, node: 'node-9' }, SECRET, 120),
  });
  assert.equal(r.status, 502);
  assert.equal(await fileExists(finalPath(hash)), false);
  assert.deepEqual(await tmpLeftovers(), []);
});

await test('bad input is rejected: invalid hash, bad URL, wrong protocol, missing ticket, bad JSON', async () => {
  const c = setup('input checks');
  assert.equal((await callReplicate({ ...c, hash: 'xyz' })).status, 400);
  assert.equal((await callReplicate({ ...c, sourceUrl: 'not a url' })).status, 400);
  assert.equal((await callReplicate({ ...c, sourceUrl: 'file:///etc/passwd' })).status, 400);
  assert.equal((await callReplicate({ ...c, sourceTicket: undefined })).status, 400);
  assert.equal((await callReplicate({ ...c, body: '{not json' })).status, 400);
});

await test('after all the failures, no temp files are left over', async () => {
  assert.deepEqual(await tmpLeftovers(), []);
});

source.close();
target.close();
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);