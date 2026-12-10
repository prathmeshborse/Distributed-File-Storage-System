// Shapes database rows into the JSON the read-only API returns (and the UI draws).
// Pure functions: no database, no Redis, no clock.

// Per-chunk replica map for GET /api/files/:fileId.
//
//   rows: one row per (chunk, location), or one row with node_id = null for a chunk with no location:
//         [{ chunk_id, chunk_index, chunk_hash, size, node_id, location_status, node_status }]
//   replicas: the target number of copies
//
// A copy is "healthy" when it is committed AND its node is alive right now.
// Returns [{ chunkId, index, hash, size, healthyCopies, state, copies: [{ node, status, nodeStatus }] }]
//   state: 'healthy'            healthyCopies >= replicas
//          'under-replicated'   0 < healthyCopies < replicas (repair will add copies)
//          'unavailable'        no healthy copy at all (a download would fail right now)
export function buildReplicaMap(rows, replicas) {
  const byIndex = new Map();
  for (const r of rows) {
    const index = Number(r.chunk_index);
    if (!byIndex.has(index)) {
      byIndex.set(index, {
        chunkId: r.chunk_id,
        index,
        hash: r.chunk_hash,
        size: Number(r.size),
        healthyCopies: 0,
        state: 'unavailable',
        copies: [],
      });
    }
    if (!r.node_id) continue;
    const chunk = byIndex.get(index);
    chunk.copies.push({ node: r.node_id, status: r.location_status, nodeStatus: r.node_status });
    if (r.location_status === 'committed' && r.node_status === 'alive') chunk.healthyCopies++;
  }

  const chunks = [...byIndex.values()].sort((a, b) => a.index - b.index);
  for (const c of chunks) {
    c.copies.sort((a, b) => a.node.localeCompare(b.node, undefined, { numeric: true }));
    if (c.healthyCopies >= replicas) c.state = 'healthy';
    else if (c.healthyCopies > 0) c.state = 'under-replicated';
  }
  return chunks;
}

// Node list for GET /api/admin/nodes.
//
//   nodeRows:   [{ id, address, status, status_changed_at, last_heartbeat }]   from the nodes table
//   usageRows:  [{ node_id, committed_chunks, committed_bytes, pending_chunks }] from chunk_locations
//   heartbeats: Map nodeId -> { at, freeBytes } for nodes with a live heartbeat key in Redis,
//               or null when Redis could not be read
//
// `status` is the Master's decision (it changes only after the heartbeat key expires).
// `heartbeat.live` is what Redis shows right now. The gap between them is the detection delay.
export function summarizeNodes(nodeRows, usageRows, heartbeats) {
  const usage = new Map(usageRows.map((u) => [u.node_id, u]));
  return nodeRows.map((n) => {
    const u = usage.get(n.id);
    const beat = heartbeats ? heartbeats.get(n.id) : undefined;
    return {
      id: n.id,
      address: n.address,
      status: n.status,
      statusChangedAt: toIso(n.status_changed_at),
      lastCameAliveAt: toIso(n.last_heartbeat),
      heartbeat:
        heartbeats === null
          ? { live: null, lastBeatAt: null, freeBytes: null } // Redis unreadable: unknown
          : {
              live: beat !== undefined,
              lastBeatAt: beat?.at ? new Date(beat.at).toISOString() : null,
              freeBytes: Number.isFinite(beat?.freeBytes) ? beat.freeBytes : null,
            },
      chunksStored: Number(u?.committed_chunks ?? 0),
      bytesStored: Number(u?.committed_bytes ?? 0),
      pendingChunks: Number(u?.pending_chunks ?? 0),
    };
  });
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  return new Date(value).toISOString();
}
