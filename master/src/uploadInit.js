import { Router } from 'express';
import pool from './db.js';
import { signTicket } from './tickets/ticket.js';
import { buildRing, validateUploadBody, planUpload } from './placement.js';

const REPLICAS = Number(process.env.REPLICAS || 3);
const TICKET_SECRET = process.env.TICKET_SECRET || 'dev-secret';
const TICKET_TTL_SECONDS = 300;

// Login is not built yet, so every upload belongs to the seeded test user.
const TEST_USER_ID = '11111111-1111-1111-1111-111111111111';

const router = Router();

// The client says: "I want to upload this file, here are its chunks (index, hash, size)."
// The Master replies: "Send each chunk to these nodes, with these signed tickets."
router.post('/files/upload-init', async (req, res) => {
	// 1) Validate the input before touching anything
	const parsed = validateUploadBody(req.body);
	if (!parsed.ok) {
		return res.status(400).json({ error: parsed.error });
	}
	const { filename, chunks, totalSize } = parsed.value;

	const client = await pool.connect(); // one connection, so the transaction stays together
	try {
		// 2) Which nodes are alive? Build the ring from them.
		const nodeRows = (
			await client.query("SELECT id, address FROM nodes WHERE status = 'alive' ORDER BY id")
		).rows;
		const ring = buildRing(nodeRows);
		const addressOf = new Map(nodeRows.map((n) => [n.id, n.address]));

		// 3) Ask the ring where each chunk should go
		const plan = planUpload(ring, chunks, REPLICAS);
		if (!plan.ok) {
			return res.status(503).json({ error: plan.error });
		}

		// 4) Record everything in ONE transaction: all of it is saved, or none of it
		await client.query('BEGIN');

		const file = (
			await client.query(
				`INSERT INTO files (user_id, filename, total_size, total_chunks)
				 VALUES ($1, $2, $3, $4)
				 RETURNING id`,
				[TEST_USER_ID, filename, totalSize, chunks.length]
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
					`INSERT INTO chunk_locations (chunk_id, node_id, status)
					 VALUES ($1, $2, 'pending')`,
					[chunkRow.id, nodeId]
				);

				targets.push({
					node: nodeId,
					url: `${addressOf.get(nodeId)}/chunks/${c.hash}`,
					ticket: signTicket(
						{ op: 'put', hash: c.hash, node: nodeId },
						TICKET_SECRET,
						TICKET_TTL_SECONDS
					),
				});
			}

			responseChunks.push({ index: c.index, hash: c.hash, size: c.size, targets });
		}
		// throw new Error('boom'); ////*** */
		await client.query('COMMIT');

		return res.status(201).json({
			fileId: file.id,
			replicas: REPLICAS,
			ticketTtlSeconds: TICKET_TTL_SECONDS,
			chunks: responseChunks,
		});
	} catch (err) {
		await client.query('ROLLBACK').catch(() => { }); // undo any half-finished inserts
		console.error('upload-init failed:', err.message);
		return res.status(500).json({ error: 'could not start upload' });
	} finally {
		client.release(); // always give the connection back to the pool
	}
});

export default router;