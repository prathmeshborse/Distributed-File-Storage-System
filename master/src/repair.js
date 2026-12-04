import { query } from './db.js';
import { verifyTicket } from './tickets/ticket.js';
import { HashRing } from './ring/HashRing.js';
import { startRepairLoop } from './repairCycle.js';
import { copyChunk } from './copyChunk.js';

const TICKET_SECRET = process.env.TICKET_SECRET || 'dev-secret';
const REPLICAS = Number(process.env.REPLICAS || 3);
// A node that died less than this long ago is expected to come back, so we do not copy yet.
const GRACE_SECONDS = Number(process.env.REPAIR_GRACE_SECONDS || 60);

// Chunks of COMPLETE files that look under-replicated, with every location row for each.
// The HAVING clause keeps the result small: it only returns chunks whose copies, on alive nodes
// or on nodes that died inside the grace period, are fewer than REPLICAS.
async function findCandidates() {
  const rows = await query(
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
    [REPLICAS, GRACE_SECONDS]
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

const getAliveNodes = () => query(`SELECT id, address FROM nodes WHERE status = 'alive' ORDER BY id`);

// Ring built from the alive nodes only: it gives the preferred order of nodes for a chunk.
function makePlacement(aliveNodes) {
  const ring = new HashRing(150);
  for (const n of aliveNodes) ring.addNode(n.id);
  return (hash) => ring.getNodes(hash, aliveNodes.length);
}

const verifyReceipt = (receipt, hash, node) =>
  verifyTicket(receipt, TICKET_SECRET, { op: 'stored', hash, node }).ok;

// A repaired copy is committed straight away (the receipt was verified).
const recordCopy = (chunkId, nodeId) =>
  query(
    `INSERT INTO chunk_locations (chunk_id, node_id, status)
     VALUES ($1, $2, 'committed')
     ON CONFLICT (chunk_id, node_id) DO UPDATE SET status = 'committed'`,
    [chunkId, nodeId]
  );

export function startRepair() {
  return startRepairLoop({
    findCandidates,
    getAliveNodes,
    makePlacement,
    copyChunk: (args) => copyChunk(args, TICKET_SECRET),
    verifyReceipt,
    recordCopy,
    replicas: REPLICAS,
    graceSeconds: GRACE_SECONDS,
    // Throttle: at most this many chunk copies per pass, so repair cannot starve normal traffic.
    maxCopies: Number(process.env.REPAIR_MAX_COPIES || 10),
    intervalMs: Number(process.env.REPAIR_INTERVAL_MS || 5000),
  });
}