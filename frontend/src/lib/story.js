// Turns the current state into one plain sentence: "what is happening now".
// Pure function, tested in frontend/test/story.test.js.
//
//   upload  the upload running from this page, or null:
//           { name, stage: 'hashing'|'sending'|'completing'|'saved'|'rejected', done, total, failed, failedNodes }
//   file    the Master's view of the file in the grid (GET /api/files/:id), or null
//   nodes   GET /api/admin/nodes          procs   the controller's GET /nodes, or null
//   config  GET /api/admin/config         repairedCopies   gold cells in the grid
//   now     current time in ms
//
// Returns { phase, tone, title, detail, alerts }
//   phase  one of PHASES ids, or null when no file is involved
//   tone   'neutral' | 'busy' | 'warn' | 'down' | 'good'
//   alerts one sentence per node that is down or has crashed unnoticed

export const PHASES = [
  { id: 'split', label: 'Split' },
  { id: 'send', label: 'Send copies' },
  { id: 'save', label: 'Save' },
  { id: 'heal', label: 'Repair' },
  { id: 'safe', label: 'All safe' },
];

const list = (items) =>
  items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function nodeAlerts(nodes = [], procs = null, now = Date.now()) {
  const alerts = [];
  const procById = new Map((procs ?? []).map((p) => [p.id, p]));
  for (const n of nodes) {
    const p = procById.get(n.id);
    const crashed = p && p.state === 'stopped';
    if (crashed && n.status === 'alive') {
      const s = p.stoppedAt ? Math.max(0, Math.round((now - new Date(p.stoppedAt).getTime()) / 1000)) : null;
      alerts.push({
        nodeId: n.id,
        tone: 'warn',
        text: `${n.id} has crashed, but the Master hasn't noticed yet${s !== null ? ` (${s} s)` : ''}. It is waiting for heartbeats that will not come.`,
      });
    } else if (n.status === 'dead') {
      alerts.push({
        nodeId: n.id,
        tone: 'down',
        text:
          !p || crashed
            ? `${n.id} is offline. The Master knows, and sends no new copies there.`
            : `${n.id} is starting again. The Master will see it at its next heartbeat.`,
      });
    } else if (p && p.state === 'starting') {
      alerts.push({ nodeId: n.id, tone: 'warn', text: `${n.id} is starting.` });
    }
  }
  return alerts;
}

export function describeNow({ upload, file, nodes, procs, config, repairedCopies = 0, now = Date.now() }) {
  const alerts = nodeAlerts(nodes ?? [], procs, now);
  const say = (phase, tone, title, detail) => ({ phase, tone, title, detail, alerts });

  if (upload?.stage === 'hashing') {
    return say(
      'split',
      'busy',
      `Splitting ${upload.name} into ${plural(upload.total, 'chunk')}`,
      'Each chunk gets a fingerprint, so a damaged copy can always be spotted later.'
    );
  }

  if (upload?.stage === 'sending') {
    const title = `Sending copies: ${upload.done} of ${plural(upload.total, 'chunk')} done`;
    if (upload.failed > 0) {
      return say(
        'send',
        'warn',
        title,
        `${plural(upload.failed, 'copy', 'copies')} did not arrive because ${list(upload.failedNodes)} ${
          upload.failedNodes.length === 1 ? 'is' : 'are'
        } down. A chunk only needs 2 of its 3 copies, so the upload can still succeed.`
      );
    }
    return say('send', 'busy', title, 'Each chunk goes to 3 different nodes at the same time.');
  }

  if (upload?.stage === 'completing') {
    return say(
      'save',
      'busy',
      'Checking the receipts',
      'The Master saves the file only if every chunk has at least 2 confirmed copies.'
    );
  }

  if (upload?.stage === 'rejected') {
    return say(
      'save',
      'down',
      `${upload.name} was not saved`,
      'Some chunks got fewer than 2 copies. Start the stopped nodes and upload it again.'
    );
  }

  if (!file) {
    if (upload?.stage === 'saved')
      return say('save', 'busy', `${upload.name} is saved`, 'Checking its copies.');
    return say(
      null,
      'neutral',
      'Start by uploading a file',
      'Pick any file in step 1. Choose Slow, so you have time to stop a node while it uploads.'
    );
  }

  if (file.status !== 'complete') {
    return say(
      null,
      'neutral',
      `${file.filename} was never saved`,
      'Its upload stopped before enough copies were confirmed. Nothing of it can be downloaded.'
    );
  }

  const missing = file.chunkHealth.underReplicated + file.chunkHealth.unavailable;
  if (missing > 0) {
    const grace = config?.repairGraceSeconds ?? 60;
    const recentlyDead = (nodes ?? []).filter(
      (n) =>
        n.status === 'dead' && n.statusChangedAt && now - new Date(n.statusChangedAt).getTime() < grace * 1000
    );
    const detail =
      recentlyDead.length > 0
        ? `The Master waits up to ${grace} s for ${list(recentlyDead.map((n) => n.id))} to come back, then copies the chunks to another node.`
        : 'The Master is copying them to other nodes. This takes a few seconds.';
    return say(
      'heal',
      'warn',
      `${file.filename} is saved, but ${plural(missing, 'chunk is', 'chunks are')} missing a copy`,
      detail
    );
  }

  return say(
    'safe',
    'good',
    `${file.filename} is safe`,
    `Every chunk has ${file.replicas} copies on different nodes.${
      repairedCopies > 0
        ? ` ${plural(repairedCopies, 'copy was', 'copies were')} repaired after the crash.`
        : ''
    }`
  );
}
