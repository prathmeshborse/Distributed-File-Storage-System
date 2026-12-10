import { useState } from 'react';
import { NODES } from '../lib/api.js';
import { countCells } from '../lib/replicaGrid.js';
import { bytes, plural, secondsSince } from '../lib/format.js';
import { Card, Badge, Button } from './ui.jsx';
import { IconServer, IconStop, IconPlay, IconUpload } from './icons.jsx';

// Grid columns: chunk number, then one column per node. Node cards use the same columns,
// so every card sits right above the copies it holds.
const COLUMNS = 'grid grid-cols-[2.5rem_repeat(5,minmax(0,1fr))] gap-2 sm:gap-3';

const CELL = {
  planned: 'border border-dashed border-blue-300 bg-white',
  sending: 'bg-blue-200 animate-pulse-soft',
  stored: 'bg-blue-600',
  failed: 'bg-rose-500',
  repaired: 'bg-amber-400 ring-2 ring-amber-200',
  pending: 'border border-dashed border-slate-300 bg-white',
  stale: 'stripes bg-blue-50',
  lost: 'bg-slate-300',
};

const CELL_TEXT = {
  planned: 'planned',
  sending: 'sending',
  stored: 'stored',
  failed: 'failed',
  repaired: 'repaired',
  pending: 'not confirmed',
  stale: 'on an offline node',
  lost: 'lost',
};

const LEGEND = ['stored', 'sending', 'failed', 'repaired', 'stale'];

// Combine the real process (controller) with what the Master believes.
function condition(node, proc) {
  const masterAlive = node?.status === 'alive';
  if (!proc) return masterAlive ? { tone: 'good', text: 'Online' } : { tone: 'down', text: 'Offline' };
  if (proc.state === 'starting') return { tone: 'busy', text: 'Starting' };
  if (proc.state === 'running')
    return masterAlive ? { tone: 'good', text: 'Online' } : { tone: 'busy', text: 'Rejoining' };
  return masterAlive ? { tone: 'warn', text: 'Crashed' } : { tone: 'down', text: 'Offline' };
}

// One line of explanation, only when a node is not simply online.
const NOTE = {
  Crashed: 'The Master has not noticed yet',
  Rejoining: 'Waiting for its next heartbeat',
  Offline: 'No new copies go here',
  Starting: 'Coming back up',
};

const CARD_TONE = {
  good: 'border-slate-100 bg-white',
  busy: 'border-blue-100 bg-blue-50/40',
  warn: 'border-amber-200 bg-amber-50/60',
  down: 'border-rose-200 bg-rose-50/50',
};

function NodeCard({ id, node, proc, controllerOnline, now, onStop, onStart, locked }) {
  const [pending, setPending] = useState(false);
  const c = condition(node, controllerOnline ? proc : null);
  const running = proc && proc.state !== 'stopped';
  const downFor = proc?.state === 'stopped' ? secondsSince(proc.stoppedAt, now) : null;

  async function act() {
    setPending(true);
    try {
      await (running ? onStop(id) : onStart(id));
    } finally {
      setPending(false);
    }
  }

  return (
    <article
      className={`flex min-w-0 flex-col gap-3 rounded-xl border p-3 transition-colors ${CARD_TONE[c.tone]}`}
      aria-label={`${id}, ${c.text}`}
    >
      <div className="flex items-center gap-2">
        <IconServer className="size-4 shrink-0 text-slate-400" />
        <h3 className="truncate text-sm font-semibold text-slate-900">{id}</h3>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone={c.tone} dot>
          {c.text}
        </Badge>
        {downFor !== null && <span className="text-xs text-slate-500">{downFor} s</span>}
      </div>

      {NOTE[c.text] && <p className="text-xs leading-snug text-slate-600">{NOTE[c.text]}</p>}

      <p className="text-xs text-slate-500">
        <span className="text-lg font-semibold text-slate-900">{node?.chunksStored ?? '–'}</span>{' '}
        {node?.chunksStored === 1 ? 'chunk' : 'chunks'}
        <span className="block">{bytes(node?.bytesStored)}</span>
      </p>

      {controllerOnline && (
        <Button
          size="sm"
          variant={running ? 'stop' : 'start'}
          className="mt-auto w-full"
          onClick={act}
          disabled={pending || locked || !proc || proc.state === 'starting'}
        >
          {running ? <IconStop className="size-3.5" /> : <IconPlay className="size-3.5" />}
          {pending ? (running ? 'Stopping' : 'Starting') : running ? 'Stop' : 'Start'}
        </Button>
      )}
    </article>
  );
}

export default function Cluster({ nodes, procs, grid, now, onStop, onStart, locked }) {
  const byId = new Map((nodes ?? []).map((n) => [n.id, n]));
  const procById = new Map((procs ?? []).map((p) => [p.id, p]));
  const down = (id) => byId.get(id)?.status === 'dead' || procById.get(id)?.state === 'stopped';
  const counts = countCells(grid);

  return (
    <Card id="cluster" className="scroll-mt-24 p-4 sm:p-6" aria-labelledby="cluster-title">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div>
          <h2 id="cluster-title" className="text-lg font-semibold text-slate-900">
            Your cluster
          </h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Five storage nodes. Below each node, every block is a copy of one chunk of your file.
          </p>
        </div>
        <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-slate-600" aria-label="Legend">
          {LEGEND.map((s) => (
            <li key={s} className="flex items-center gap-1.5">
              <span className={`inline-block size-3 rounded-sm ${CELL[s]}`} aria-hidden="true" />
              {CELL_TEXT[s]}
            </li>
          ))}
        </ul>
      </div>

      <div className="relative -mx-4 mt-5 overflow-x-auto px-4 sm:-mx-6 sm:px-6">
        <div className="min-w-[640px]">
          <div className={COLUMNS}>
            <div aria-hidden="true" />
            {NODES.map(({ id }) => (
              <NodeCard
                key={id}
                id={id}
                node={byId.get(id)}
                proc={procById.get(id)}
                controllerOnline={procs !== null}
                now={now}
                onStop={onStop}
                onStart={onStart}
                locked={locked}
              />
            ))}
          </div>

          <div className="mt-3 rounded-xl bg-slate-50 py-3">
            {!grid ? (
              <div className="flex flex-col items-center px-6 py-12 text-center">
                <span className="flex size-11 items-center justify-center rounded-xl bg-white text-blue-600 shadow-sm">
                  <IconUpload />
                </span>
                <p className="mt-3 font-medium text-slate-900">Your file will appear here</p>
                <p className="mt-1 max-w-sm text-sm text-slate-500">
                  Each row is one chunk. Each blue block is a copy of it, in the column of the node that holds
                  it.
                </p>
              </div>
            ) : (
              <>
                <div className="flex items-baseline gap-2 px-3 pb-3">
                  <h3 className="truncate text-sm font-semibold text-slate-900">
                    {grid.filename || 'Untitled'}
                  </h3>
                  <span className="shrink-0 text-xs text-slate-500">
                    {plural(grid.rows.length, 'chunk')},{' '}
                    {plural(counts.stored + counts.repaired, 'copy', 'copies')} in place
                    {counts.failed > 0 && `, ${counts.failed} failed`}
                    {counts.repaired > 0 && `, ${counts.repaired} repaired`}
                  </span>
                </div>
                <div
                  className="max-h-[420px] space-y-1.5 overflow-y-auto"
                  role="table"
                  aria-label={`Copies of ${grid.filename}`}
                >
                  {grid.rows.map((row) => (
                    <div key={row.index} className={COLUMNS} role="row">
                      <div
                        role="rowheader"
                        className="text-right text-xs leading-5 text-slate-400 tabular-nums"
                        title={`${bytes(row.size)}, fingerprint ${row.hash.slice(0, 12)}`}
                      >
                        {row.index}
                      </div>
                      {NODES.map(({ id }) => {
                        const s = row.cells[id];
                        return (
                          <div
                            key={id}
                            role="cell"
                            title={s ? `${CELL_TEXT[s]} on ${id}` : undefined}
                            aria-label={`chunk ${row.index} on ${id}: ${s ? CELL_TEXT[s] : 'no copy'}`}
                            className={`mx-1 h-5 rounded-md transition-colors duration-300 ${
                              s ? CELL[s] : down(id) ? 'bg-rose-100/70' : 'bg-slate-200/50'
                            }`}
                          />
                        );
                      })}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
