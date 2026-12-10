// The replica grid: one row per chunk, one cell per node.
// Pure functions (no React), so they are easy to test: frontend/test/replicaGrid.test.js.
//
// Cell states:
//   planned    the Master chose this node; nothing sent yet
//   sending    the bytes are on their way
//   stored     the node confirmed the copy (or the Master lists it as committed)
//   failed     the node refused or was unreachable
//   repaired   the repair loop added this copy after the upload
//   pending    the Master issued a ticket but nobody confirmed it (a file still uploading)
//   stale      a committed copy on a node the Master currently considers dead
//   lost       the Master marked this copy as lost
//
// A grid: { fileId, filename, replicas, rows: [{ index, chunkId, hash, size, cells: { nodeId: state } }] }

export const CELL_STATES = ['planned', 'sending', 'stored', 'failed', 'repaired', 'pending', 'stale', 'lost'];

const withCell = (grid, index, node, state) => ({
  ...grid,
  rows: grid.rows.map((r) => (r.index === index ? { ...r, cells: { ...r.cells, [node]: state } } : r)),
});

// Build the grid from the 'planned' upload event.
export function gridFromPlan(e, filename = '') {
  return {
    fileId: e.fileId,
    filename,
    replicas: e.replicas,
    rows: e.chunks.map((c) => ({
      index: c.index,
      chunkId: null,
      hash: c.hash,
      size: c.size,
      cells: Object.fromEntries(c.nodes.map((n) => [n, 'planned'])),
    })),
  };
}

// Apply one event from uploadFile({ onEvent }). Unknown events leave the grid unchanged.
export function applyUploadEvent(grid, e, filename) {
  if (e.type === 'planned') return gridFromPlan(e, filename ?? grid?.filename ?? '');
  if (!grid) return grid;
  switch (e.type) {
    case 'replica-start':
      return withCell(grid, e.index, e.node, 'sending');
    case 'replica-stored':
      return withCell(grid, e.index, e.node, 'stored');
    case 'replica-failed':
      return withCell(grid, e.index, e.node, 'failed');
    default:
      return grid;
  }
}

// Merge the Master's view (GET /api/files/:id) into the grid.
//   repaired: Set of "chunkId:nodeId" from the event log's repair.copied events
// What the client saw during the upload is kept where the Master has no copy
// (a 'failed' cell stays failed), so the history of the upload stays visible.
export function applyServerDetail(grid, detail, repaired = new Set()) {
  const base = grid && grid.fileId === detail.id ? grid : null;
  const previous = new Map((base?.rows ?? []).map((r) => [r.index, r]));

  const rows = detail.chunks.map((c) => {
    const before = previous.get(c.index);
    const cells = { ...(before?.cells ?? {}) };
    for (const copy of c.copies) {
      const was = cells[copy.node];
      let state;
      if (copy.status === 'committed') {
        if (repaired.has(`${c.chunkId}:${copy.node}`)) state = 'repaired';
        else if (was === 'repaired') state = 'repaired';
        else state = 'stored';
        if (copy.nodeStatus !== 'alive') state = 'stale';
      } else if (copy.status === 'pending') {
        state = was === 'sending' || was === 'planned' ? was : 'pending';
      } else {
        state = 'lost';
      }
      cells[copy.node] = state;
    }
    // A cell the client thought was stored but the Master no longer lists: keep only failures.
    for (const [node, state] of Object.entries(cells)) {
      const listed = c.copies.some((x) => x.node === node);
      if (!listed && state !== 'failed') delete cells[node];
    }
    return { index: c.index, chunkId: c.chunkId, hash: c.hash, size: c.size, cells };
  });

  return { fileId: detail.id, filename: detail.filename, replicas: detail.replicas, rows };
}

// Counts per state, for the summary line under the grid.
export function countCells(grid) {
  const counts = Object.fromEntries(CELL_STATES.map((s) => [s, 0]));
  for (const r of grid?.rows ?? []) for (const s of Object.values(r.cells)) counts[s]++;
  return counts;
}

// Set of "chunkId:nodeId" for every repair copy in a list of Master events.
export function repairedSet(events) {
  return new Set(events.filter((e) => e.type === 'repair.copied').map((e) => `${e.chunkId}:${e.to}`));
}
