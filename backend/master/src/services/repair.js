import { verifyReceipt } from '@dfs/common/tickets';
import { HashRing } from '../domain/ring/HashRing.js';
import { startRepairLoop } from './repairCycle.js';
import { copyChunk } from './copyChunk.js';

// Wires the repair loop (repairCycle.js) to PostgreSQL, the network and the event log.
export function startRepair({ db, config, events }) {
  const { replicas, repairGraceSeconds: graceSeconds, ticketSecret: secret } = config;

  // Chunks of COMPLETE files that look under-replicated, with every location row for each.
  // The HAVING clause keeps the result small: it only returns chunks whose copies, on alive nodes
  // or on nodes that died inside the grace period, are fewer than REPLICAS.
  async function findCandidates() {
    const rows = await db.query(
      `SELECT c.id AS chunk_id,
              c.chunk_index,
              c.chunk_hash AS hash,
              c.size,
              COALESCE(
                json_agg(json_build_object(
                  'node', cl.node_id,
                  'status', cl.status,
                  'nodeStatus', n.status,
                  'address', n.address,
                  'deadForSeconds',
                    CASE WHEN n.status = 'dead'
                         THEN EXTRACT(EPOCH FROM (now() - n.status_changed_at)) END
                )) FILTER (WHERE cl.node_id IS NOT NULL),
                '[]'::json
              ) AS copies
       FROM chunks c
       JOIN files f ON f.id = c.file_id AND f.status = 'complete'
       LEFT JOIN chunk_locations cl ON cl.chunk_id = c.id
       LEFT JOIN nodes n ON n.id = cl.node_id
       GROUP BY c.id
       HAVING count(*) FILTER (
                WHERE cl.status = 'committed'
                  AND (n.status = 'alive'
                       OR (n.status = 'dead' AND n.status_changed_at > now() - make_interval(secs => $2)))
              ) < $1
       ORDER BY c.chunk_index, c.id`,
      [replicas, graceSeconds]
    );

    return rows.map((r) => ({
      chunkId: r.chunk_id,
      index: r.chunk_index,
      hash: r.hash,
      size: r.size,
      copies: r.copies.map((c) => ({
        ...c,
        deadForSeconds: c.deadForSeconds == null ? null : Number(c.deadForSeconds),
      })),
    }));
  }

  const getAliveNodes = () => db.query(`SELECT id, address FROM nodes WHERE status = 'alive' ORDER BY id`);

  // Ring built from the alive nodes only: it gives the preferred order of nodes for a chunk.
  function makePlacement(aliveNodes) {
    const ring = new HashRing(150);
    for (const n of aliveNodes) ring.addNode(n.id);
    return (hash) => ring.getNodes(hash, aliveNodes.length);
  }

  // A repaired copy is committed straight away: the target's receipt was verified first.
  const recordCopy = (chunkId, nodeId) =>
    db.query(
      `INSERT INTO chunk_locations (chunk_id, node_id, status)
       VALUES ($1, $2, 'committed')
       ON CONFLICT (chunk_id, node_id) DO UPDATE SET status = 'committed'`,
      [chunkId, nodeId]
    );

  return startRepairLoop({
    findCandidates,
    getAliveNodes,
    makePlacement,
    copyChunk: (args) => copyChunk(args, secret),
    verifyReceipt: (receipt, hash, node) => verifyReceipt(receipt, hash, node, secret).ok,
    recordCopy,
    onEvent: ({ type, ...data }) => events.add(type, data),
    replicas,
    graceSeconds,
    maxCopies: config.repairMaxCopies, // throttle, so repair cannot starve normal traffic
    intervalMs: config.repairIntervalMs,
  });
}
