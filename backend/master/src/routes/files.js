import { Router } from 'express';
import { buildManifest } from '../domain/manifest.js';
import { buildReplicaMap } from '../domain/views.js';
import { UUID_RE, handle } from './util.js';

const FILE_STATUSES = ['uploading', 'complete', 'failed'];

const fileJson = (f) => ({
  id: f.id,
  filename: f.filename,
  totalSize: Number(f.total_size),
  totalChunks: Number(f.total_chunks),
  status: f.status,
  createdAt: new Date(f.created_at).toISOString(),
});

// Read-only file routes: the list, one file's replica map, and the download manifest.
export function createFilesRouter({ db, config }) {
  const { replicas, ticketSecret: secret, ticketTtlSeconds } = config;
  const router = Router();

  // GET /files?status=complete&limit=100
  // Newest first. Each file carries a health summary: how many of its chunks have
  // `replicas` healthy copies, fewer, or none (a healthy copy is committed on an alive node).
  router.get(
    '/files',
    handle('listing files', async (req, res) => {
      const status = req.query.status;
      if (status !== undefined && !FILE_STATUSES.includes(status)) {
        return res.status(400).json({ error: `status must be one of ${FILE_STATUSES.join(', ')}` });
      }
      const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 1000);

      const rows = await db.query(
        `SELECT f.id, f.filename, f.total_size, f.total_chunks, f.status, f.created_at,
                count(h.id) FILTER (WHERE h.healthy >= $1)                AS healthy_chunks,
                count(h.id) FILTER (WHERE h.healthy > 0 AND h.healthy < $1) AS under_replicated_chunks,
                count(h.id) FILTER (WHERE h.healthy = 0)                  AS unavailable_chunks
         FROM files f
         LEFT JOIN (
           SELECT c.file_id, c.id, count(n.id) AS healthy
           FROM chunks c
           LEFT JOIN chunk_locations cl ON cl.chunk_id = c.id AND cl.status = 'committed'
           LEFT JOIN nodes n            ON n.id = cl.node_id AND n.status = 'alive'
           GROUP BY c.id
         ) h ON h.file_id = f.id
         WHERE ($2::text IS NULL OR f.status = $2::text)
         GROUP BY f.id
         ORDER BY f.created_at DESC
         LIMIT $3`,
        [replicas, status ?? null, limit]
      );

      res.json({
        replicas,
        files: rows.map((f) => ({
          ...fileJson(f),
          chunkHealth: {
            healthy: Number(f.healthy_chunks),
            underReplicated: Number(f.under_replicated_chunks),
            unavailable: Number(f.unavailable_chunks),
          },
        })),
      });
    })
  );

  // GET /files/:fileId
  // The file plus every chunk with every copy: which node, its status (pending, committed, lost)
  // and whether that node is alive. This is the grid the UI draws.
  router.get(
    '/files/:fileId',
    handle('reading file', async (req, res) => {
      const { fileId } = req.params;
      if (!UUID_RE.test(fileId)) return res.status(400).json({ error: 'fileId must be a UUID' });

      const files = await db.query(
        `SELECT id, filename, total_size, total_chunks, status, created_at FROM files WHERE id = $1`,
        [fileId]
      );
      if (files.length === 0) return res.status(404).json({ error: 'file not found' });

      const rows = await db.query(
        `SELECT c.id AS chunk_id, c.chunk_index, c.chunk_hash, c.size,
                cl.node_id, cl.status AS location_status, n.status AS node_status
         FROM chunks c
         LEFT JOIN chunk_locations cl ON cl.chunk_id = c.id
         LEFT JOIN nodes n            ON n.id = cl.node_id
         WHERE c.file_id = $1
         ORDER BY c.chunk_index, cl.node_id`,
        [fileId]
      );

      const chunks = buildReplicaMap(rows, replicas);
      const count = (state) => chunks.filter((c) => c.state === state).length;
      res.json({
        ...fileJson(files[0]),
        replicas,
        chunkHealth: {
          healthy: count('healthy'),
          underReplicated: count('under-replicated'),
          unavailable: count('unavailable'),
        },
        chunks,
      });
    })
  );

  // GET /files/:fileId/manifest
  // Where can the client download each chunk? Each chunk's committed copies on alive nodes,
  // each with a signed 'get' ticket. The ring is NOT used here: reads trust the database,
  // which records where data really is.
  router.get(
    '/files/:fileId/manifest',
    handle('building manifest', async (req, res) => {
      const { fileId } = req.params;
      if (!UUID_RE.test(fileId)) return res.status(400).json({ error: 'fileId must be a UUID' });

      const files = await db.query(`SELECT id, filename, total_size, status FROM files WHERE id = $1`, [
        fileId,
      ]);
      if (files.length === 0) return res.status(404).json({ error: 'file not found' });
      const file = files[0];

      // A file that was never completed must not be served.
      if (file.status !== 'complete') {
        return res.status(409).json({ error: `file is ${file.status}, not downloadable` });
      }

      // One row per (chunk, committed copy on an alive node). The LEFT JOINs keep chunks that
      // currently have NO usable copy, so the client can report them.
      const rows = await db.query(
        `SELECT c.chunk_index, c.chunk_hash, c.size, n.id AS node_id, n.address
         FROM chunks c
         LEFT JOIN chunk_locations cl ON cl.chunk_id = c.id AND cl.status = 'committed'
         LEFT JOIN nodes n            ON n.id = cl.node_id AND n.status = 'alive'
         WHERE c.file_id = $1
         ORDER BY c.chunk_index, n.id`,
        [fileId]
      );

      res.json(buildManifest({ file, rows, secret, ttlSeconds: ticketTtlSeconds }));
    })
  );

  return router;
}
