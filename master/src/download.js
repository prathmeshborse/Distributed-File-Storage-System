
import { Router } from 'express';
import { query } from './db.js';
import { buildManifest } from './manifest.js';

const TICKET_SECRET = process.env.TICKET_SECRET || 'dev-secret';
const TICKET_TTL_SECONDS = 300;

// Same placeholder user as the upload routes, until login is built.
const TEST_USER_ID = '11111111-1111-1111-1111-111111111111';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const router = Router();

// The client asks: "Where can I get the chunks of this file?"
// The Master answers with each chunk's hash and size, plus the nodes that hold a
// COMMITTED copy (and are alive), each with a signed 'get' ticket.
// The ring is NOT used here: reads trust the database, which records where data really is.
router.get('/files/:fileId/manifest', async (req, res) => {
  const { fileId } = req.params;
  if (!UUID_RE.test(fileId)) {
    return res.status(400).json({ error: 'fileId must be a UUID' });
  }

  try {
    const files = await query(
      `SELECT id, filename, total_size, status
       FROM files
       WHERE id = $1 AND user_id = $2`,
      [fileId, TEST_USER_ID]
    );
    if (files.length === 0) {
      return res.status(404).json({ error: 'file not found' });
    }
    const file = files[0];

    // A file that was never completed must not be served.
    if (file.status !== 'complete') {
      return res.status(409).json({ error: `file is ${file.status}, not downloadable` });
    }

    // One row per (chunk, committed copy on an alive node).
    // LEFT JOINs keep chunks that currently have NO usable copy, so the client can report them.
    const rows = await query(
      `SELECT c.chunk_index, c.chunk_hash, c.size, n.id AS node_id, n.address
       FROM chunks c
       LEFT JOIN chunk_locations cl ON cl.chunk_id = c.id AND cl.status = 'committed'
       LEFT JOIN nodes n            ON n.id = cl.node_id AND n.status = 'alive'
       WHERE c.file_id = $1
       ORDER BY c.chunk_index, n.id`,
      [fileId]
    );

    const manifest = buildManifest({
      file,
      rows,
      secret: TICKET_SECRET,
      ttlSeconds: TICKET_TTL_SECONDS,
    });
    return res.status(200).json(manifest);
  } catch (err) {
    console.error('manifest failed:', err.message);
    return res.status(500).json({ error: 'could not build manifest' });
  }
});

export default router;
