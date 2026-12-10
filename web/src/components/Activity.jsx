import { clock } from '../lib/format.js';

// Turn a Master event into one plain sentence and a tone (up, down, repair, neutral).
function describe(e, stopsBefore) {
  switch (e.type) {
    case 'node.dead': {
      const stop = stopsBefore(e.nodeId, e.at);
      const delay = stop ? Math.round((new Date(e.at) - new Date(stop.at)) / 1000) : null;
      return {
        tone: 'down',
        text: `Master marked ${e.nodeId} dead`,
        detail: delay !== null ? `${delay} s after it was stopped` : 'its heartbeats stopped',
      };
    }
    case 'node.alive':
      return { tone: 'up', text: `${e.nodeId} is back`, detail: 'the Master sees its heartbeats again' };
    case 'upload.started':
      return { tone: 'neutral', text: `Upload started: ${e.filename}`, detail: `${e.totalChunks} chunks` };
    case 'upload.completed':
      return {
        tone: 'up',
        text: `${e.filename} saved`,
        detail: e.underReplicatedChunks
          ? `${e.underReplicatedChunks} chunk${e.underReplicatedChunks === 1 ? '' : 's'} short a copy`
          : 'every copy in place',
      };
    case 'upload.rejected':
      return {
        tone: 'down',
        text: `${e.filename} not saved`,
        detail: `chunks ${e.failedChunks.join(', ')} had too few copies`,
      };
    case 'repair.copied':
      return {
        tone: 'repair',
        text: `Repaired chunk ${e.chunkIndex}`,
        detail: `copied from ${e.from} to ${e.to}`,
      };
    case 'repair.failed':
      return {
        tone: 'down',
        text: `Repair of chunk ${e.chunkIndex} failed`,
        detail: `${e.from} to ${e.to}: ${e.reason}`,
      };
    default:
      return { tone: 'neutral', text: e.type, detail: '' };
  }
}

// Everything that happened, newest first: the Master's events plus what was done from this page.
export default function Activity({ events, local }) {
  // Find the most recent stop of a node made before `at`, to show how long detection took.
  const stops = local.filter((l) => l.kind === 'stop' || /stopped node-\d+$/.test(l.text));
  const stopsBefore = (nodeId, at) =>
    stops
      .filter((s) => (s.nodeId ?? s.text.split(' ').pop()) === nodeId && s.at <= at)
      .sort((a, b) => (a.at < b.at ? 1 : -1))[0];

  const items = [
    ...events.map((e) => ({ key: `m${e.id}`, at: e.at, ...describe(e, stopsBefore) })),
    ...local.map((l, i) => ({ key: `l${i}`, at: l.at, tone: l.tone, text: l.text, detail: '', mine: true })),
  ]
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    .slice(0, 80);

  return (
    <section className="panel activity" aria-labelledby="activity-title">
      <h2 id="activity-title">Activity</h2>
      {items.length === 0 ? (
        <p className="help">Uploads, crashes and repairs show up here as they happen.</p>
      ) : (
        <ol className="feed" aria-live="polite">
          {items.map((it) => (
            <li key={it.key} className={`feed-item tone-${it.tone}${it.mine ? ' feed-mine' : ''}`}>
              <time dateTime={it.at}>{clock(it.at)}</time>
              <span className="dot" aria-hidden="true" />
              <p>
                {it.text}
                {it.detail && <span className="feed-detail">{it.detail}</span>}
              </p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
