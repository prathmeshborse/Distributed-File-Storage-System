import { Router } from 'express';
import { NODE_COUNT } from '@dfs/common/cluster';
import { summarizeNodes } from '../domain/views.js';
import { MAX_CHUNKS, MAX_CHUNK_SIZE } from '../domain/placement.js';
import { handle } from './util.js';

// Read-only views of the cluster, for the command line tools and the UI.
export function createAdminRouter({ db, heartbeats, config, events }) {
  const router = Router();

  // GET /admin/nodes
  // Every node with the Master's status, what Redis shows right now, and what it stores.
  router.get(
    '/admin/nodes',
    handle('listing nodes', async (_req, res) => {
      const nodeRows = await db.query(
        `SELECT id, address, status, status_changed_at, last_heartbeat FROM nodes ORDER BY id`
      );
      const usageRows = await db.query(
        `SELECT cl.node_id,
                count(*) FILTER (WHERE cl.status = 'committed')                AS committed_chunks,
                COALESCE(sum(c.size) FILTER (WHERE cl.status = 'committed'), 0) AS committed_bytes,
                count(*) FILTER (WHERE cl.status = 'pending')                  AS pending_chunks
         FROM chunk_locations cl
         JOIN chunks c ON c.id = cl.chunk_id
         GROUP BY cl.node_id`
      );

      // Redis being down must not break this page: report heartbeats as unknown instead.
      let beats = null;
      try {
        beats = await heartbeats.read(nodeRows.map((n) => n.id));
      } catch {
        beats = null;
      }

      res.json(summarizeNodes(nodeRows, usageRows, beats));
    })
  );

  // GET /admin/replication
  // How healthy is the data right now? "Healthy copies" = committed copies on nodes that are
  // alive RIGHT NOW (no grace period here: this shows what a download could use at this moment).
  //   { replicas: 3, total: 40, underReplicated: 6, chunksByHealthyCopies: { "2": 6, "3": 34 } }
  router.get(
    '/admin/replication',
    handle('reading replication status', async (_req, res) => {
      const rows = await db.query(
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
        if (healthy < config.replicas) underReplicated += chunks;
      }

      res.json({
        replicas: config.replicas,
        graceSeconds: config.repairGraceSeconds,
        total,
        underReplicated,
        chunksByHealthyCopies,
      });
    })
  );

  // GET /admin/config
  // The settings the UI needs to explain what it shows. The secret is never included.
  router.get('/admin/config', (_req, res) => {
    res.json({
      nodeCount: NODE_COUNT,
      replicas: config.replicas,
      writeQuorum: config.writeQuorum,
      ticketTtlSeconds: config.ticketTtlSeconds,
      heartbeatTtlSeconds: config.heartbeatTtlSeconds,
      monitorIntervalMs: config.monitorIntervalMs,
      warmupMs: config.warmupMs,
      repairGraceSeconds: config.repairGraceSeconds,
      repairIntervalMs: config.repairIntervalMs,
      repairMaxCopies: config.repairMaxCopies,
      maxChunks: MAX_CHUNKS,
      maxChunkSize: MAX_CHUNK_SIZE,
    });
  });

  // GET /admin/events?after=<id>&limit=200
  // Recent cluster events, oldest first. Poll with the last id you saw. See services/eventLog.js.
  router.get('/admin/events', (req, res) => {
    const after = req.query.after === undefined ? 0 : Number(req.query.after);
    if (!Number.isInteger(after) || after < 0) {
      return res.status(400).json({ error: 'after must be a whole number >= 0' });
    }
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 200, 1), 1000);
    res.json(events.since(after, limit));
  });

  return router;
}
