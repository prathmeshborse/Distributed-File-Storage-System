import assert from 'node:assert/strict';
import { test, done } from '@dfs/common/testing';
import {
  gridFromPlan,
  applyUploadEvent,
  applyServerDetail,
  countCells,
  repairedSet,
} from '../src/lib/replicaGrid.js';

console.log('\nReplica grid tests\n');

const plan = {
  type: 'planned',
  fileId: 'f1',
  replicas: 3,
  writeQuorum: 2,
  chunks: [
    { index: 0, size: 10, hash: 'h0', nodes: ['node-1', 'node-2', 'node-3'] },
    { index: 1, size: 10, hash: 'h1', nodes: ['node-2', 'node-4', 'node-5'] },
  ],
};

test('the plan creates one row per chunk with planned cells', () => {
  const g = gridFromPlan(plan, 'a.bin');
  assert.equal(g.filename, 'a.bin');
  assert.deepEqual(g.rows[0].cells, { 'node-1': 'planned', 'node-2': 'planned', 'node-3': 'planned' });
  assert.equal(g.rows.length, 2);
});

test('upload events move cells through sending, stored and failed', () => {
  let g = applyUploadEvent(null, plan, 'a.bin');
  g = applyUploadEvent(g, { type: 'replica-start', index: 0, node: 'node-1' });
  assert.equal(g.rows[0].cells['node-1'], 'sending');
  g = applyUploadEvent(g, { type: 'replica-stored', index: 0, node: 'node-1' });
  g = applyUploadEvent(g, { type: 'replica-failed', index: 1, node: 'node-4' });
  assert.equal(g.rows[0].cells['node-1'], 'stored');
  assert.equal(g.rows[1].cells['node-4'], 'failed');
  assert.equal(g.rows[1].cells['node-2'], 'planned');
});

test('events before a plan, and unknown events, change nothing', () => {
  assert.equal(applyUploadEvent(null, { type: 'replica-start', index: 0, node: 'node-1' }), null);
  const g = gridFromPlan(plan);
  assert.equal(applyUploadEvent(g, { type: 'hashing', done: 1, total: 2 }), g);
});

const detail = (copies1) => ({
  id: 'f1',
  filename: 'a.bin',
  replicas: 3,
  chunks: [
    {
      chunkId: 'c0',
      index: 0,
      hash: 'h0',
      size: 10,
      copies: ['node-1', 'node-2', 'node-3'].map((n) => ({
        node: n,
        status: 'committed',
        nodeStatus: 'alive',
      })),
    },
    { chunkId: 'c1', index: 1, hash: 'h1', size: 10, copies: copies1 },
  ],
});

test('after the upload, a failed copy stays visible and the repair copy turns gold', () => {
  let g = gridFromPlan(plan, 'a.bin');
  g = applyUploadEvent(g, { type: 'replica-failed', index: 1, node: 'node-4' });
  const server = detail([
    { node: 'node-2', status: 'committed', nodeStatus: 'alive' },
    { node: 'node-5', status: 'committed', nodeStatus: 'alive' },
    { node: 'node-1', status: 'committed', nodeStatus: 'alive' },
  ]);
  g = applyServerDetail(g, server, new Set(['c1:node-1']));
  assert.equal(g.rows[1].chunkId, 'c1');
  assert.equal(g.rows[1].cells['node-4'], 'failed');
  assert.equal(g.rows[1].cells['node-1'], 'repaired');
  assert.equal(g.rows[1].cells['node-2'], 'stored');
});

test('a repaired cell stays gold on later polls, even without the event', () => {
  const server = detail([{ node: 'node-1', status: 'committed', nodeStatus: 'alive' }]);
  let g = applyServerDetail(null, server, new Set(['c1:node-1']));
  g = applyServerDetail(g, server, new Set());
  assert.equal(g.rows[1].cells['node-1'], 'repaired');
});

test('copies on a dead node show as stale; pending and lost are kept apart', () => {
  const g = applyServerDetail(
    null,
    detail([
      { node: 'node-2', status: 'committed', nodeStatus: 'dead' },
      { node: 'node-4', status: 'pending', nodeStatus: 'alive' },
      { node: 'node-5', status: 'lost', nodeStatus: 'alive' },
    ])
  );
  assert.deepEqual(g.rows[1].cells, { 'node-2': 'stale', 'node-4': 'pending', 'node-5': 'lost' });
});

test('a different file replaces the grid instead of merging', () => {
  const g = applyServerDetail(gridFromPlan(plan), { ...detail([]), id: 'other' });
  assert.equal(g.fileId, 'other');
  assert.deepEqual(g.rows[1].cells, {});
});

test('countCells and repairedSet', () => {
  let g = gridFromPlan(plan);
  g = applyUploadEvent(g, { type: 'replica-failed', index: 0, node: 'node-1' });
  const c = countCells(g);
  assert.equal(c.planned, 5);
  assert.equal(c.failed, 1);
  const set = repairedSet([
    { type: 'repair.copied', chunkId: 'c1', to: 'node-3' },
    { type: 'node.dead', nodeId: 'node-2' },
  ]);
  assert.deepEqual([...set], ['c1:node-3']);
});

await done();
