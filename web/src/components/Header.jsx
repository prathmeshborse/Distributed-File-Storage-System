import { MASTER_URL } from '../lib/api.js';

// One line that says whether the cluster is healthy, and the rules it runs by.
export default function Header({ config, nodes, masterError, controllerError }) {
  const alive = nodes?.filter((n) => n.status === 'alive').length ?? 0;
  const total = nodes?.length ?? config?.nodeCount ?? 5;

  let status;
  if (masterError && !nodes) status = { tone: 'down', text: `Master unreachable at ${MASTER_URL}` };
  else if (masterError) status = { tone: 'down', text: 'Master stopped answering' };
  else if (!nodes) status = { tone: 'neutral', text: 'Connecting to the Master' };
  else if (alive === total) status = { tone: 'up', text: `All ${total} nodes alive` };
  else status = { tone: 'warn', text: `${alive} of ${total} nodes alive` };

  return (
    <header className="header">
      <div className="brand">
        <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
          <rect width="32" height="32" rx="7" fill="var(--blueprint)" />
          {[8, 14.5, 21].map((y) =>
            [7, 13.5, 20].map((x) => (
              <rect
                key={`${x}-${y}`}
                x={x}
                y={y}
                width="5"
                height="5"
                rx="1"
                fill={x === 13.5 && y === 14.5 ? 'var(--gold)' : 'var(--cyan)'}
              />
            ))
          )}
        </svg>
        <h1>Distributed File Store</h1>
      </div>

      <p className={`status status-${status.tone}`} role="status">
        <span className="dot" aria-hidden="true" />
        {status.text}
      </p>

      {config && (
        <p className="rules">
          Every chunk gets {config.replicas} copies. A file is saved once each chunk has {config.writeQuorum}.
        </p>
      )}

      {controllerError && <p className="hint">Start and stop need the node controller: run npm run nodes.</p>}
    </header>
  );
}
