import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, done } from '../src/testing.js';
import {
  makeReceipt,
  verifyReceipt,
  signHeartbeat,
  verifyHeartbeat,
  signTicket,
  HEARTBEAT_SUBJECT,
} from '../src/tickets.js';
import { cors, getBearerToken } from '../src/http.js';
import { envReader } from '../src/env.js';
import { NODES, NODE_COUNT, nodeById } from '../src/cluster.js';

console.log('\nShared package tests\n');

const SECRET = 'common-test-secret';
const H = 'c'.repeat(64);
const T0 = 1_700_000_000_000;

// ---------- receipts and heartbeats ----------

test('a receipt proves one node stored one chunk', () => {
  const r = makeReceipt(H, 'node-2', SECRET, T0);
  assert.equal(verifyReceipt(r, H, 'node-2', SECRET, T0).ok, true);
  assert.equal(verifyReceipt(r, H, 'node-3', SECRET, T0).reason, 'wrong node');
  assert.equal(verifyReceipt(r, 'd'.repeat(64), 'node-2', SECRET, T0).reason, 'wrong chunk');
});

test('a receipt lasts one hour', () => {
  const r = makeReceipt(H, 'node-2', SECRET, T0);
  assert.equal(verifyReceipt(r, H, 'node-2', SECRET, T0 + 3599 * 1000).ok, true);
  assert.equal(verifyReceipt(r, H, 'node-2', SECRET, T0 + 3601 * 1000).reason, 'expired');
});

test('an upload ticket is not a receipt', () => {
  const put = signTicket({ op: 'put', hash: H, node: 'node-2' }, SECRET, 300, T0);
  assert.equal(verifyReceipt(put, H, 'node-2', SECRET, T0).reason, 'wrong operation');
});

test('a heartbeat is bound to its node and expires after 10 seconds', () => {
  const beat = signHeartbeat('node-1', SECRET, T0);
  assert.equal(verifyHeartbeat(beat, SECRET, 'node-1', T0 + 10_000).ok, true);
  assert.equal(verifyHeartbeat(beat, SECRET, 'node-2', T0).reason, 'wrong node');
  assert.equal(verifyHeartbeat(beat, SECRET, 'node-1', T0 + 11_000).reason, 'expired');
  assert.equal(HEARTBEAT_SUBJECT, 'heartbeat');
});

// ---------- http helpers ----------

function fakeRes() {
  const headers = {};
  return {
    headers,
    statusCode: 200,
    ended: false,
    setHeader: (k, v) => (headers[k.toLowerCase()] = v),
    end() {
      this.ended = true;
    },
  };
}

test('getBearerToken reads "Authorization: Bearer <token>" only', () => {
  assert.equal(getBearerToken({ headers: { authorization: 'Bearer abc.def' } }), 'abc.def');
  assert.equal(getBearerToken({ headers: { authorization: 'Basic abc' } }), undefined);
  assert.equal(getBearerToken({ headers: {} }), undefined);
});

test('cors answers a preflight with 204 and never calls the route', () => {
  const res = fakeRes();
  let nextCalled = false;
  const answered = cors({ origin: '*' })({ method: 'OPTIONS' }, res, () => (nextCalled = true));
  assert.equal(answered, true);
  assert.equal(res.statusCode, 204);
  assert.equal(res.ended, true);
  assert.equal(nextCalled, false);
  assert.match(res.headers['access-control-allow-headers'], /Authorization/);
});

test('cors adds the headers to normal requests and continues', () => {
  const res = fakeRes();
  let nextCalled = false;
  cors({ origin: 'http://127.0.0.1:5173' })({ method: 'GET' }, res, () => (nextCalled = true));
  assert.equal(nextCalled, true);
  assert.equal(res.headers['access-control-allow-origin'], 'http://127.0.0.1:5173');
  assert.equal(res.headers.vary, 'Origin');
});

// ---------- env reader ----------

test('envReader uses defaults and parses values', () => {
  const env = envReader({ A: '7', B: 'false', C: 'x' });
  assert.equal(env.int('A', 1), 7);
  assert.equal(env.int('MISSING', 3), 3);
  assert.equal(env.bool('B', true), false);
  assert.equal(env.str('C', 'y'), 'x');
  env.check();
});

test('envReader reports every problem at once', () => {
  const env = envReader({ PORT: 'abc', N: '99', FLAG: 'maybe' });
  env.int('PORT', 1, { min: 1, max: 65535 });
  env.int('N', 1, { max: 10 });
  env.bool('FLAG', true);
  env.require(false, 'a cross-setting rule failed');
  assert.throws(
    () => env.check('svc'),
    (err) => {
      assert.match(err.message, /^svc: invalid settings/);
      assert.match(err.message, /PORT/);
      assert.match(err.message, /N must be/);
      assert.match(err.message, /FLAG/);
      assert.match(err.message, /cross-setting/);
      return true;
    }
  );
});

// ---------- cluster layout ----------

test('the cluster has five nodes on ports 4001-4005', () => {
  assert.equal(NODE_COUNT, 5);
  assert.deepEqual(
    NODES.map((n) => [n.id, n.port]),
    [1, 2, 3, 4, 5].map((i) => [`node-${i}`, 4000 + i])
  );
  assert.equal(nodeById('node-3').address, 'http://127.0.0.1:4003');
});

test('schema.sql seeds exactly the nodes in cluster.js', async () => {
  const sql = await readFile(new URL('../../../backend/master/db/schema.sql', import.meta.url), 'utf8');
  const seeded = [...sql.matchAll(/\('(node-\d+)',\s*'([^']+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(
    seeded,
    NODES.map((n) => [n.id, n.address])
  );
});

await done();
