import assert from 'node:assert/strict';
import { signTicket, verifyTicket } from './ticket.js';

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

const SECRET = 'test-secret-do-not-use-in-production';
const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const req = { op: 'put', hash: HASH, node: 'node-2' };
const T0 = 1_700_000_000_000; // a fixed "current time" in milliseconds

console.log('\nTicket tests\n');

test('a fresh, correct ticket is accepted', () => {
  const t = signTicket(req, SECRET, 300, T0);
  assert.deepEqual(verifyTicket(t, SECRET, req, T0 + 1000), { ok: true });
});

test('a ticket signed with a different secret is rejected', () => {
  const t = signTicket(req, 'some-other-secret', 300, T0);
  const r = verifyTicket(t, SECRET, req, T0);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad signature');
});

test('a tampered payload is rejected', () => {
  const t = signTicket(req, SECRET, 300, T0);
  const [payloadB64, sig] = t.split('.');
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());
  payload.hash = OTHER_HASH; // attacker edits the hash but cannot re-sign it
  const forged = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
  const r = verifyTicket(forged, SECRET, { ...req, hash: OTHER_HASH }, T0);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad signature');
});

test('an expired ticket is rejected', () => {
  const t = signTicket(req, SECRET, 300, T0);
  const r = verifyTicket(t, SECRET, req, T0 + 301 * 1000);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'expired');
});

test('a ticket is still valid just before it expires', () => {
  const t = signTicket(req, SECRET, 300, T0);
  assert.equal(verifyTicket(t, SECRET, req, T0 + 299 * 1000).ok, true);
});

test('wrong operation is rejected (put ticket used for get)', () => {
  const t = signTicket(req, SECRET, 300, T0);
  const r = verifyTicket(t, SECRET, { ...req, op: 'get' }, T0);
  assert.equal(r.reason, 'wrong operation');
});

test('wrong chunk is rejected (ticket for chunk A used for chunk B)', () => {
  const t = signTicket(req, SECRET, 300, T0);
  const r = verifyTicket(t, SECRET, { ...req, hash: OTHER_HASH }, T0);
  assert.equal(r.reason, 'wrong chunk');
});

test('wrong node is rejected (ticket for node-2 used on node-3)', () => {
  const t = signTicket(req, SECRET, 300, T0);
  const r = verifyTicket(t, SECRET, { ...req, node: 'node-3' }, T0);
  assert.equal(r.reason, 'wrong node');
});

test('garbage tokens are rejected as malformed', () => {
  for (const bad of ['', 'abc', 'a.b.c', undefined, null, 12345]) {
    const r = verifyTicket(bad, SECRET, req, T0);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'malformed', `token ${String(bad)}`);
  }
});

test('a signature of the wrong length does not crash verification', () => {
  const t = signTicket(req, SECRET, 300, T0);
  const [payloadB64] = t.split('.');
  const r = verifyTicket(`${payloadB64}.AAAA`, SECRET, req, T0);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad signature');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);