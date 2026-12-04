import { Router } from 'express';
import { query } from './db.js';

const REPLICAS = Number(process.env.REPLICAS || 3);
const GRACE_SECONDS = Number(process.env.REPAIR_GRACE_SECONDS || 60);

const router = Router();

// How healthy is the data right now?
// "Healthy copies" = committed copies on nodes that are alive RIGHT NOW (no grace period here:
// this shows what a download could use at this moment).
//   { replicas: 3, total: 40, underReplicated: 6, chunksByHealthyCopies: { "2": 6, "3": 34 } }
router.get('/admin/replication', async (_req, res) => {
  try {
    const rows = await query(
      `SELECT healthy, count(*) AS chunks
       FROM (
         SELECT c.id, count(n.id) AS healthy
         FROM chunks c
         JOIN files f ON f.id = c.file_id AND f.status = 'complete'
         LEFT JOIN chunk_locations cl ON cl.chunk_id = c.id AND cl.status = 'committed'
         LEFT JOIN nodes n ON n.id = cl.node_id AND n.status = 'alive'
         GROUP BY c.id
       ) t
       GROUP BY healthy
       ORDER BY healthy`
    );

    const chunksByHealthyCopies = {};
    let total = 0;
    let underReplicated = 0;
    for (const r of rows) {
      const healthy = Number(r.healthy);
      const chunks = Number(r.chunks);
      chunksByHealthyCopies[healthy] = chunks;
      total += chunks;
      if (healthy < REPLICAS) underReplicated += chunks;
    }

    res.json({ replicas: REPLICAS, graceSeconds: GRACE_SECONDS, total, underReplicated, chunksByHealthyCopies });
  } catch (err) {
    console.error('replication stats failed:', err.message);
    res.status(500).json({ error: 'could not read replication status' });
  }
});

export default router;