import assert from 'node:assert/strict';
import { test, done } from '@dfs/common/testing';
import { describeNow, nodeAlerts, PHASES } from '../src/lib/story.js';

console.log('\n"What is happening now" tests\n');

const NOW = Date.parse('2026-12-10T10:00:00Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const node = (id, status = 'alive', changedSecondsAgo = 300) => ({
  id,
  status,
  statusChangedAt: ago(changedSecondsAgo),
});
const proc = (id, state = 'running', stoppedSecondsAgo = null) => ({
  id,
  state,
  stoppedAt: stoppedSecondsAgo === null ? null : ago(stoppedSecondsAgo),
});
const file = (health, status = 'complete') => ({
  filename: 'video.mp4',
  status,
  replicas: 3,
  chunkHealth: { healthy: 10, underReplicated: 0, unavailable: 0, ...health },
});

test('the phases are a fixed sequence', () => {
  assert.deepEqual(
    PHASES.map((p) => p.id),
    ['split', 'send', 'save', 'heal', 'safe']
  );
});

test('nothing going on: invite the first upload', () => {
  const s = describeNow({ upload: null, file: null, nodes: [], now: NOW });
  assert.equal(s.phase, null);
  assert.equal(s.title, 'Start by uploading a file');
});

test('hashing and sending', () => {
  const h = describeNow({ upload: { name: 'a.bin', stage: 'hashing', total: 12 }, now: NOW });
  assert.equal(h.phase, 'split');
  assert.equal(h.title, 'Splitting a.bin into 12 chunks');
  const s = describeNow({
    upload: { name: 'a.bin', stage: 'sending', done: 4, total: 12, failed: 0, failedNodes: [] },
    now: NOW,
  });
  assert.equal(s.phase, 'send');
  assert.equal(s.title, 'Sending copies: 4 of 12 chunks done');
  assert.equal(s.tone, 'busy');
});

test('failed copies during sending are explained', () => {
  const s = describeNow({
    upload: { name: 'a.bin', stage: 'sending', done: 6, total: 12, failed: 3, failedNodes: ['node-3'] },
    now: NOW,
  });
  assert.equal(s.tone, 'warn');
  assert.match(s.detail, /^3 copies did not arrive because node-3 is down/);
});

test('a rejected upload says what to do', () => {
  const s = describeNow({ upload: { name: 'a.bin', stage: 'rejected' }, now: NOW });
  assert.equal(s.tone, 'down');
  assert.match(s.detail, /Start the stopped nodes/);
});

test('saved with missing copies: waiting for a recently dead node', () => {
  const s = describeNow({
    upload: { name: 'video.mp4', stage: 'saved' },
    file: file({ healthy: 7, underReplicated: 3 }),
    nodes: [node('node-1'), node('node-3', 'dead', 10)],
    config: { repairGraceSeconds: 60 },
    now: NOW,
  });
  assert.equal(s.phase, 'heal');
  assert.equal(s.title, 'video.mp4 is saved, but 3 chunks are missing a copy');
  assert.match(s.detail, /waits up to 60 s for node-3/);
});

test('saved with missing copies and no recent death: repair is under way', () => {
  const s = describeNow({
    file: file({ healthy: 9, underReplicated: 1 }),
    nodes: [node('node-1')],
    now: NOW,
  });
  assert.equal(s.title, 'video.mp4 is saved, but 1 chunk is missing a copy');
  assert.match(s.detail, /copying them/);
});

test('all copies in place, mentioning the repairs', () => {
  const s = describeNow({ file: file({}), repairedCopies: 4, now: NOW });
  assert.equal(s.phase, 'safe');
  assert.equal(s.tone, 'good');
  assert.equal(
    s.detail,
    'Every chunk has 3 copies on different nodes. 4 copies were repaired after the crash.'
  );
});

test('a file that was never completed', () => {
  const s = describeNow({ file: file({}, 'uploading'), now: NOW });
  assert.equal(s.phase, null);
  assert.equal(s.title, 'video.mp4 was never saved');
});

test('alerts: crashed but not noticed, offline, and restarting', () => {
  const alerts = nodeAlerts(
    [node('node-1'), node('node-2'), node('node-3', 'dead'), node('node-4', 'dead')],
    [proc('node-1'), proc('node-2', 'stopped', 6), proc('node-3', 'stopped', 40), proc('node-4', 'running')],
    NOW
  );
  assert.deepEqual(
    alerts.map((a) => [a.nodeId, a.tone]),
    [
      ['node-2', 'warn'],
      ['node-3', 'down'],
      ['node-4', 'down'],
    ]
  );
  assert.match(alerts[0].text, /hasn't noticed yet \(6 s\)/);
  assert.match(alerts[1].text, /is offline/);
  assert.match(alerts[2].text, /is starting again/);
});

test('without the controller, only the Master view is used', () => {
  const alerts = nodeAlerts([node('node-3', 'dead')], null, NOW);
  assert.match(alerts[0].text, /^node-3 is offline/);
});

await done();
