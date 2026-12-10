import { NODES } from '../lib/api.js';
import { countCells } from '../lib/replicaGrid.js';
import { bytes, plural, shortId } from '../lib/format.js';
import NodeTile from './NodeTile.jsx';

const CELL_TEXT = {
  planned: 'planned',
  sending: 'sending',
  stored: 'stored',
  failed: 'failed',
  repaired: 'repaired',
  pending: 'not confirmed',
  stale: 'on a dead node',
  lost: 'lost',
};

const LEGEND = ['stored', 'sending', 'failed', 'repaired', 'stale'];

// The nodes as columns, the chunks of one file as rows. Each node's card sits above its column.
export default function Rack({ nodes, procs, grid, now, onStop, onStart, locked }) {
  const byId = new Map((nodes ?? []).map((n) => [n.id, n]));
  const procById = new Map((procs ?? []).map((p) => [p.id, p]));
  const isDown = (id) => byId.get(id)?.status === 'dead' || procById.get(id)?.state === 'stopped';
  const counts = countCells(grid);

  return (
    <section className="rack" aria-label="Nodes and where each chunk is stored">
      <div className="rack-row rack-nodes">
        <div className="rack-corner" aria-hidden="true" />
        {NODES.map(({ id }) => (
          <NodeTile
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

      <div className="grid-panel">
        {!grid ? (
          <p className="grid-empty">
            Upload a file or pick one from your files. Every copy of every chunk appears here, in the column
            of the node that holds it.
          </p>
        ) : (
          <>
            <div className="grid-title">
              <h2>{grid.filename || 'Untitled'}</h2>
              <span className="grid-id" title={grid.fileId}>
                {shortId(grid.fileId)}
              </span>
            </div>
            <div className="grid-scroll" role="table" aria-label={`Copies of ${grid.filename}`}>
              {grid.rows.map((row) => (
                <div className="rack-row grid-row" role="row" key={row.index}>
                  <div className="chunk-label" role="rowheader" title={`${row.hash} (${bytes(row.size)})`}>
                    {row.index}
                  </div>
                  {NODES.map(({ id }) => {
                    const state = row.cells[id];
                    return (
                      <div
                        role="cell"
                        key={id}
                        className={`cell${state ? ` cell-${state}` : ''}${isDown(id) ? ' cell-down' : ''}`}
                        aria-label={`chunk ${row.index} on ${id}: ${state ? CELL_TEXT[state] : 'no copy'}`}
                        title={state ? `${CELL_TEXT[state]} on ${id}` : undefined}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
            <GridSummary grid={grid} counts={counts} />
          </>
        )}
      </div>
    </section>
  );
}

function GridSummary({ grid, counts }) {
  const copies = counts.stored + counts.repaired;
  const parts = [`${plural(grid.rows.length, 'chunk')}`, `${plural(copies, 'copy', 'copies')} in place`];
  if (counts.sending) parts.push(`${counts.sending} sending`);
  if (counts.failed) parts.push(`${counts.failed} failed`);
  if (counts.repaired) parts.push(`${counts.repaired} repaired`);
  if (counts.stale) parts.push(`${counts.stale} on dead nodes`);

  return (
    <div className="grid-foot">
      <p>{parts.join(', ')}</p>
      <ul className="legend" aria-label="Legend">
        {LEGEND.map((s) => (
          <li key={s}>
            <span className={`cell cell-${s} legend-swatch`} aria-hidden="true" />
            {CELL_TEXT[s]}
          </li>
        ))}
      </ul>
    </div>
  );
}
