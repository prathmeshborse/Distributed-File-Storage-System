import { Router } from 'express';
import { signTicket } from '@dfs/common/tickets';
import { buildRing, validateUploadBody, planUpload } from '../domain/placement.js';
import { validateCompleteBody, evaluateConfirmations } from '../domain/quorum.js';
import { UUID_RE } from './util.js';

// Upload is two calls to the Master with the byte transfer in between:
//
//   1. POST /files/upload-init      "here are my chunks" -> "send each one to these nodes, with these tickets"
//   2. (client sends the bytes straight to the nodes and collects their signed receipts)
//   3. POST /files/:fileId/complete "here are the receipts" -> quorum checked, file marked complete
export function createUploadRouter({ db, config, events }) {
  const { replicas, writeQuorum, ticketSecret: secret, ticketTtlSeconds } = config;
  const router = Router();

  router.post('/files/upload-init', async (req, res) => {
    // 1) Validate the input before touching anything
    const parsed = validateUploadBody(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const { filename, chunks, totalSize } = parsed.value;

    const client = await db.pool.connect(); // one connection, so the transaction stays together
    try {
      // 2) Which nodes are alive? Build the ring from them.
      const nodeRows = (
        await client.query("SELECT id, address FROM nodes WHERE status = 'alive' ORDER BY id")
      ).rows;
      const ring = buildRing(nodeRows);
      const addressOf = new Map(nodeRows.map((n) => [n.id, n.address]));

      // 3) Ask the ring where each chunk should go
      const plan = planUpload(ring, chunks, replicas);
      if (!plan.ok) return res.status(503).json({ error: plan.error });

      // 4) Record everything in ONE transaction: all of it is saved, or none of it
      await client.query('BEGIN');

      const file = (
        await client.query(
          `INSERT INTO files (filename, total_size, total_chunks)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [filename, totalSize, chunks.length]
        )
      ).rows[0];

      const responseChunks = [];
      for (const c of plan.chunks) {
        const chunkRow = (
          await client.query(
            `INSERT INTO chunks (file_id, chunk_index, chunk_hash, size)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [file.id, c.index, c.hash, c.size]
          )
        ).rows[0];

        const targets = [];
        for (const nodeId of c.nodes) {
          // 'pending' = a ticket was issued, but the node has not confirmed the write yet
          await client.query(
            `INSERT INTO chunk_locations (chunk_id, node_id, status) VALUES ($1, $2, 'pending')`,
            [chunkRow.id, nodeId]
          );
          targets.push({
            node: nodeId,
            url: `${addressOf.get(nodeId)}/chunks/${c.hash}`,
            ticket: signTicket({ op: 'put', hash: c.hash, node: nodeId }, secret, ticketTtlSeconds),
          });
        }
        responseChunks.push({ index: c.index, hash: c.hash, size: c.size, targets });
      }

      await client.query('COMMIT');

      events.add('upload.started', {
        fileId: file.id,
        filename,
        totalSize,
        totalChunks: chunks.length,
      });

      return res.status(201).json({
        fileId: file.id,
        replicas,
        writeQuorum,
        ticketTtlSeconds,
        chunks: responseChunks,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {}); // undo any half-finished inserts
      console.error('upload-init failed:', err.message);
      return res.status(500).json({ error: 'could not start upload' });
    } finally {
      client.release(); // always give the connection back to the pool
    }
  });

  // The Master verifies the receipts, checks the write quorum, and only then turns
  // 'pending' copies into 'committed' ones and marks the file complete.
  router.post('/files/:fileId/complete', async (req, res) => {
    const { fileId } = req.params;
    if (!UUID_RE.test(fileId)) return res.status(400).json({ error: 'fileId must be a UUID' });

    const client = await db.pool.connect();
    // Undo everything and reply, in one step.
    const bail = async (status, body) => {
      await client.query('ROLLBACK');
      return res.status(status).json(body);
    };

    try {
      await client.query('BEGIN');

      // FOR UPDATE locks this file's row until we finish, so two "complete" calls
      // for the same file cannot run at the same time and corrupt each other.
      const fileRes = await client.query(
        `SELECT id, filename, status, total_chunks FROM files WHERE id = $1 FOR UPDATE`,
        [fileId]
      );
      if (fileRes.rowCount === 0) return await bail(404, { error: 'file not found' });
      const file = fileRes.rows[0];

      // Calling complete twice is harmless (idempotent).
      if (file.status === 'complete') {
        return await bail(200, { fileId, status: 'complete', alreadyComplete: true });
      }
      if (file.status !== 'uploading') {
        return await bail(409, { error: `file is ${file.status}, cannot complete` });
      }

      const parsed = validateCompleteBody(req.body, file.total_chunks);
      if (!parsed.ok) return await bail(400, { error: parsed.error });

      // Each chunk with the nodes that were PLANNED for it (the pending rows)
      const chunkRows = (
        await client.query(
          `SELECT c.id,
                  c.chunk_index AS index,
                  c.chunk_hash  AS hash,
                  COALESCE(
                    array_agg(cl.node_id ORDER BY cl.node_id) FILTER (WHERE cl.status = 'pending'),
                    '{}'
                  ) AS planned_nodes
           FROM chunks c
           LEFT JOIN chunk_locations cl ON cl.chunk_id = c.id
           WHERE c.file_id = $1
           GROUP BY c.id
           ORDER BY c.chunk_index`,
          [fileId]
        )
      ).rows;

      const evaluation = evaluateConfirmations({
        chunks: chunkRows.map((r) => ({
          id: r.id,
          index: r.index,
          hash: r.hash,
          plannedNodes: r.planned_nodes,
        })),
        report: parsed.value,
        quorum: writeQuorum,
        secret,
      });

      if (!evaluation.ok) {
        // Nothing is changed. The client can re-upload the missing chunks and call complete again.
        const failedChunks = evaluation.chunks
          .filter((c) => !c.metQuorum)
          .map((c) => ({ index: c.index, confirmed: c.confirmed.length, needed: writeQuorum }));
        await client.query('ROLLBACK');
        events.add('upload.rejected', {
          fileId,
          filename: file.filename,
          reason: 'write quorum not met',
          failedChunks: failedChunks.map((c) => c.index),
        });
        return res.status(409).json({ error: 'write quorum not met', quorum: writeQuorum, failedChunks });
      }

      // Quorum met everywhere: make it official
      for (const c of evaluation.chunks) {
        if (c.confirmed.length > 0) {
          await client.query(
            `UPDATE chunk_locations SET status = 'committed'
             WHERE chunk_id = $1 AND node_id = ANY($2) AND status = 'pending'`,
            [c.chunkId, c.confirmed]
          );
        }
        if (c.unconfirmed.length > 0) {
          // A copy nobody confirmed is not a copy. Remove the row so it is never counted;
          // the repair loop will bring this chunk back up to the full replica count.
          await client.query(
            `DELETE FROM chunk_locations
             WHERE chunk_id = $1 AND node_id = ANY($2) AND status = 'pending'`,
            [c.chunkId, c.unconfirmed]
          );
        }
      }

      await client.query(`UPDATE files SET status = 'complete' WHERE id = $1`, [fileId]);
      await client.query('COMMIT');

      const summary = evaluation.chunks.map((c) => ({
        index: c.index,
        confirmedReplicas: c.confirmed.length,
        confirmedNodes: c.confirmed,
        underReplicated: c.confirmed.length < replicas,
      }));
      const underReplicatedChunks = summary.filter((s) => s.underReplicated).length;

      events.add('upload.completed', {
        fileId,
        filename: file.filename,
        underReplicatedChunks,
      });

      return res.status(200).json({
        fileId,
        status: 'complete',
        quorum: writeQuorum,
        replicas,
        underReplicatedChunks,
        chunks: summary,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('complete failed:', err.message);
      return res.status(500).json({ error: 'could not complete upload' });
    } finally {
      client.release();
    }
  });

  return router;
}
