import { Router } from 'express';
import pool from './db.js';
import { validateCompleteBody, evaluateConfirmations } from './quorum.js';

const REPLICAS = Number(process.env.REPLICAS || 3);
const WRITE_QUORUM = Number(process.env.WRITE_QUORUM || 2);
const TICKET_SECRET = process.env.TICKET_SECRET || 'dev-secret';

// Same placeholder user as upload-init, until login is built.
const TEST_USER_ID = '11111111-1111-1111-1111-111111111111';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const router = Router();

// The client says: "I uploaded the chunks. Here are the receipts the nodes gave me."
// The Master verifies the receipts, checks the write quorum, and only then
// turns 'pending' copies into 'committed' ones and marks the file complete.
router.post('/files/:fileId/complete', async (req, res) => {
    const { fileId } = req.params;
    if (!UUID_RE.test(fileId)) {
        return res.status(400).json({ error: 'fileId must be a UUID' });
    }

    const client = await pool.connect();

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
            `SELECT id, status, total_chunks FROM files
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
            [fileId, TEST_USER_ID]
        );
        if (fileRes.rowCount === 0) {
            return await bail(404, { error: 'file not found' });
        }
        const file = fileRes.rows[0];

        // Calling complete twice is harmless (idempotent).
        if (file.status === 'complete') {
            return await bail(200, { fileId, status: 'complete', alreadyComplete: true });
        }
        if (file.status !== 'uploading') {
            return await bail(409, { error: `file is ${file.status}, cannot complete` });
        }

        // Validate what the client sent
        const parsed = validateCompleteBody(req.body, file.total_chunks);
        if (!parsed.ok) {
            return await bail(400, { error: parsed.error });
        }

        // Load each chunk with the nodes that were PLANNED for it (the pending rows)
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

        const chunks = chunkRows.map((r) => ({
            id: r.id,
            index: r.index,
            hash: r.hash,
            plannedNodes: r.planned_nodes,
        }));

        // Verify receipts and apply the write quorum
        const evaluation = evaluateConfirmations({
            chunks,
            report: parsed.value,
            quorum: WRITE_QUORUM,
            secret: TICKET_SECRET,
        });

        if (!evaluation.ok) {
            // Nothing is changed. The client can re-upload the missing chunks and call complete again.
            return await bail(409, {
                error: 'write quorum not met',
                quorum: WRITE_QUORUM,
                failedChunks: evaluation.chunks
                    .filter((c) => !c.metQuorum)
                    .map((c) => ({ index: c.index, confirmed: c.confirmed.length, needed: WRITE_QUORUM })),
            });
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
            underReplicated: c.confirmed.length < REPLICAS,
        }));

        return res.status(200).json({
            fileId,
            status: 'complete',
            quorum: WRITE_QUORUM,
            replicas: REPLICAS,
            underReplicatedChunks: summary.filter((s) => s.underReplicated).length,
            chunks: summary,
        });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        console.error('complete failed:', err.message);
        return res.status(500).json({ error: 'could not complete upload' });
    } finally {
        client.release();
    }
});

export default router;