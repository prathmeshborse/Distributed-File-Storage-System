import assert from 'node:assert/strict';
import { test, done } from '@dfs/common/testing';
import { signTicket } from '@dfs/common/tickets';
import { validateCompleteBody, evaluateConfirmations } from '../src/domain/quorum.js';

const SECRET = 'test-secret';
const H0 = 'a'.repeat(64);
const H1 = 'b'.repeat(64);
const T0 = 1_700_000_000_000;

// What a storage node returns after it stored a chunk.
const receipt = (hash, node, secret = SECRET, now = T0) =>
  signTicket({ op: 'stored', hash, node }, secret, 3600, now);

const dbChunks = () => [
  { id: 'c0', index: 0, hash: H0, plannedNodes: ['node-1', 'node-2', 'node-3'] },
  { id: 'c1', index: 1, hash: H1, plannedNodes: ['node-2', 'node-3', 'node-4'] },
];

const reportOf = (entries) => new Map(entries);
const evalWith = (report, quorum = 2, now = T0 + 1000) =>
  evaluateConfirmations({ chunks: dbChunks(), report, quorum, secret: SECRET, now });

console.log('\nQuorum tests\n');

// ---------- validateCompleteBody ----------
test('a correct body is accepted', () => {
  const r = validateCompleteBody(
    {
      chunks: [
        { index: 1, confirmations: [{ node: 'node-2', receipt: 'x' }] },
        { index: 0, confirmations: [] },
      ],
    },
    2
  );
  assert.equal(r.ok, true);
  assert.equal(r.value.get(1).length, 1);
  assert.equal(r.value.get(0).length, 0);
});

test('a body that does not report every chunk is rejected', () => {
  const r = validateCompleteBody({ chunks: [{ index: 0, confirmations: [] }] }, 2);
  assert.equal(r.ok, false);
});

test('a duplicate or out-of-range chunk index is rejected', () => {
  assert.equal(
    validateCompleteBody(
      {
        chunks: [
          { index: 0, confirmations: [] },
          { index: 0, confirmations: [] },
        ],
      },
      2
    ).ok,
    false
  );
  assert.equal(
    validateCompleteBody(
      {
        chunks: [
          { index: 0, confirmations: [] },
          { index: 7, confirmations: [] },
        ],
      },
      2
    ).ok,
    false
  );
});

test('bad shapes are rejected', () => {
  assert.equal(validateCompleteBody(null, 1).ok, false);
  assert.equal(validateCompleteBody({}, 1).ok, false);
  assert.equal(validateCompleteBody({ chunks: [{ index: 0, confirmations: 'no' }] }, 1).ok, false);
  assert.equal(
    validateCompleteBody({ chunks: [{ index: 0, confirmations: [{ node: 5, receipt: 'x' }] }] }, 1).ok,
    false
  );
  assert.equal(
    validateCompleteBody(
      { chunks: [{ index: 0, confirmations: [{ node: 'n', receipt: 'x'.repeat(5000) }] }] },
      1
    ).ok,
    false
  );
});

test('too many confirmations for one chunk are rejected', () => {
  const many = Array.from({ length: 11 }, () => ({ node: 'n', receipt: 'x' }));
  assert.equal(validateCompleteBody({ chunks: [{ index: 0, confirmations: many }] }, 1).ok, false);
});

test('extra fields from the client are dropped', () => {
  const r = validateCompleteBody(
    { chunks: [{ index: 0, confirmations: [{ node: 'n', receipt: 'r', evil: 1 }] }] },
    1
  );
  assert.deepEqual(Object.keys(r.value.get(0)[0]).sort(), ['node', 'receipt']);
});

// ---------- evaluateConfirmations ----------
test('all copies confirmed: quorum met for every chunk', () => {
  const r = evalWith(
    reportOf([
      [0, ['node-1', 'node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H0, n) }))],
      [1, ['node-2', 'node-3', 'node-4'].map((n) => ({ node: n, receipt: receipt(H1, n) }))],
    ])
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.chunks[0].confirmed, ['node-1', 'node-2', 'node-3']);
  assert.deepEqual(r.chunks[0].unconfirmed, []);
});

test('2 of 3 confirmed meets a quorum of 2, and the third is reported unconfirmed', () => {
  const r = evalWith(
    reportOf([
      [0, ['node-1', 'node-2'].map((n) => ({ node: n, receipt: receipt(H0, n) }))],
      [1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H1, n) }))],
    ])
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.chunks[0].unconfirmed, ['node-3']);
  assert.deepEqual(r.chunks[1].unconfirmed, ['node-4']);
});

test('only 1 confirmation on a chunk fails the quorum', () => {
  const r = evalWith(
    reportOf([
      [0, [{ node: 'node-1', receipt: receipt(H0, 'node-1') }]],
      [1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H1, n) }))],
    ])
  );
  assert.equal(r.ok, false);
  assert.equal(r.chunks[0].metQuorum, false);
  assert.equal(r.chunks[1].metQuorum, true);
});

test('a receipt signed with the wrong secret is not counted (forgery)', () => {
  const r = evalWith(
    reportOf([
      [0, ['node-1', 'node-2'].map((n) => ({ node: n, receipt: receipt(H0, n, 'attacker-secret') }))],
      [1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H1, n) }))],
    ])
  );
  assert.equal(r.ok, false);
  assert.deepEqual(r.chunks[0].confirmed, []);
});

test('a receipt for a different chunk is not counted', () => {
  const r = evalWith(
    reportOf([
      [0, ['node-1', 'node-2'].map((n) => ({ node: n, receipt: receipt(H1, n) }))], // chunk 1's receipts
      [1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H1, n) }))],
    ])
  );
  assert.equal(r.chunks[0].metQuorum, false);
});

test('a receipt that names a different node than the one claimed is not counted', () => {
  const r = evalWith(
    reportOf([
      [
        0,
        [
          { node: 'node-1', receipt: receipt(H0, 'node-2') }, // node-2's receipt presented as node-1
          { node: 'node-2', receipt: receipt(H0, 'node-2') },
        ],
      ],
      [1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H1, n) }))],
    ])
  );
  assert.deepEqual(r.chunks[0].confirmed, ['node-2']);
  assert.equal(r.chunks[0].metQuorum, false);
});

test('confirmations from a node that was not planned are ignored', () => {
  const r = evalWith(
    reportOf([
      [
        0,
        [
          { node: 'node-1', receipt: receipt(H0, 'node-1') },
          { node: 'node-9', receipt: receipt(H0, 'node-9') }, // valid receipt, but not in the plan
        ],
      ],
      [1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H1, n) }))],
    ])
  );
  assert.deepEqual(r.chunks[0].confirmed, ['node-1']);
  assert.equal(r.ok, false);
});

test('the same node reported twice is counted once', () => {
  const dup = { node: 'node-1', receipt: receipt(H0, 'node-1') };
  const r = evalWith(
    reportOf([
      [0, [dup, dup]],
      [1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H1, n) }))],
    ])
  );
  assert.deepEqual(r.chunks[0].confirmed, ['node-1']);
  assert.equal(r.chunks[0].metQuorum, false);
});

test('an expired receipt is not counted', () => {
  const old = (hash, n) => receipt(hash, n, SECRET, T0 - 2 * 3600 * 1000);
  const r = evalWith(
    reportOf([
      [0, ['node-1', 'node-2'].map((n) => ({ node: n, receipt: old(H0, n) }))],
      [1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: old(H1, n) }))],
    ])
  );
  assert.equal(r.ok, false);
});

test('a chunk with no report at all fails the quorum instead of crashing', () => {
  const r = evalWith(
    reportOf([[1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H1, n) }))]])
  );
  assert.equal(r.chunks[0].metQuorum, false);
  assert.deepEqual(r.chunks[0].confirmed, []);
});

test('a PUT ticket cannot be passed off as a receipt', () => {
  const putTicket = signTicket({ op: 'put', hash: H0, node: 'node-1' }, SECRET, 3600, T0);
  const r = evalWith(
    reportOf([
      [
        0,
        [
          { node: 'node-1', receipt: putTicket },
          { node: 'node-2', receipt: putTicket },
        ],
      ],
      [1, ['node-2', 'node-3'].map((n) => ({ node: n, receipt: receipt(H1, n) }))],
    ])
  );
  assert.deepEqual(r.chunks[0].confirmed, []);
});

await done();
