import { useState } from 'react';
import { bytes, ago, secondsSince } from '../lib/format.js';

// Two views of one node, side by side:
//   Process  what is really happening (from the node controller)
//   Master   what the Master believes (from heartbeats; it learns about a crash ~14 s late)
export function nodeCondition(node, proc) {
  const masterAlive = node?.status === 'alive';
  if (!proc) return { tone: masterAlive ? 'up' : 'down', label: masterAlive ? 'Alive' : 'Dead' };
  if (proc.state === 'starting') return { tone: 'warn', label: 'Starting' };
  if (proc.state === 'running') {
    return masterAlive ? { tone: 'up', label: 'Running' } : { tone: 'warn', label: 'Rejoining' };
  }
  return masterAlive ? { tone: 'warn', label: 'Crashed, not yet noticed' } : { tone: 'down', label: 'Down' };
}

export default function NodeTile({ id, node, proc, controllerOnline, now, onStop, onStart, locked }) {
  const [pending, setPending] = useState(false);
  const condition = nodeCondition(node, controllerOnline ? proc : null);
  const running = proc && proc.state !== 'stopped';
  const stoppedFor = proc?.state === 'stopped' ? secondsSince(proc.stoppedAt, now) : null;

  async function act() {
    setPending(true);
    try {
      await (running ? onStop(id) : onStart(id));
    } finally {
      setPending(false);
    }
  }

  return (
    <article className={`node node-${condition.tone}`} aria-label={`${id}: ${condition.label}`}>
      <header className="node-head">
        <h3>{id}</h3>
        <span className="node-port">:{node?.address?.split(':').pop() ?? '–'}</span>
      </header>

      <p className="node-condition">
        <span className="dot" aria-hidden="true" />
        {condition.label}
      </p>

      <dl className="node-views">
        {controllerOnline && (
          <div>
            <dt>Process</dt>
            <dd>
              {proc?.state ?? '–'}
              {stoppedFor !== null && <span className="muted"> for {stoppedFor} s</span>}
            </dd>
          </div>
        )}
        <div>
          <dt>Master</dt>
          <dd>{node?.status ?? '–'}</dd>
        </div>
        <div>
          <dt>Heartbeat</dt>
          <dd>{node?.heartbeat?.live ? ago(node.heartbeat.lastBeatAt, now) : 'none'}</dd>
        </div>
      </dl>

      <p className="node-store">
        <strong>{node?.chunksStored ?? '–'}</strong> chunks
        <span className="muted"> {bytes(node?.bytesStored)}</span>
      </p>

      {controllerOnline && (
        <button
          type="button"
          className={running ? 'btn btn-quiet btn-stop' : 'btn btn-quiet btn-start'}
          onClick={act}
          disabled={pending || locked || !proc || proc.state === 'starting'}
        >
          {pending ? (running ? 'Stopping' : 'Starting') : running ? 'Stop' : 'Start'}
        </button>
      )}
    </article>
  );
}
