import { signTicket } from '@dfs/common/tickets';

// Turn database rows into the manifest the client downloads from.
//
// `rows` come from a query that returns one row per (chunk, node holding a committed copy).
// A chunk with no usable copy appears as a single row with node_id = null.
//   [{ chunk_index, chunk_hash, size, node_id, address }, ...]
//
// Result:
//   { fileId, filename, totalSize, chunks: [{ index, hash, size, targets: [{ node, url, ticket }] }] }
// A chunk with no targets means "currently unavailable": the client reports it clearly.
export function buildManifest({ file, rows, secret, ttlSeconds = 300, now = Date.now() }) {
  const byIndex = new Map();

  for (const r of rows) {
    // Postgres returns BIGINT as a string, so convert numbers explicitly.
    const index = Number(r.chunk_index);
    if (!byIndex.has(index)) {
      byIndex.set(index, { index, hash: r.chunk_hash, size: Number(r.size), targets: [] });
    }
    if (r.node_id) {
      byIndex.get(index).targets.push({
        node: r.node_id,
        url: `${r.address}/chunks/${r.chunk_hash}`,
        ticket: signTicket({ op: 'get', hash: r.chunk_hash, node: r.node_id }, secret, ttlSeconds, now),
      });
    }
  }

  const chunks = [...byIndex.values()].sort((a, b) => a.index - b.index);

  // Spread the reads: rotate each chunk's replica list so that a different replica comes first
  // (chunk 0 starts at its 1st replica, chunk 1 at its 2nd, ...). Without this, the lowest-numbered
  // node is always tried first and serves most of the traffic. Every replica stays in the list,
  // so failover is unchanged.
  for (const chunk of chunks) {
    const n = chunk.targets.length;
    if (n > 1) {
      const start = chunk.index % n;
      chunk.targets = [...chunk.targets.slice(start), ...chunk.targets.slice(0, start)];
    }
  }

  return {
    fileId: file.id,
    filename: file.filename,
    totalSize: Number(file.total_size),
    ticketTtlSeconds: ttlSeconds,
    chunks,
  };
}
