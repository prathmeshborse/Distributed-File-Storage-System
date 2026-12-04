import express from 'express';
import uploadInit from './uploadInit.js';
import { query } from './db.js';
import complete from './complete.js';
import download from './download.js';
import heartbeatRoute from './heartbeatRoute.js';
import { startNodeHealth } from './health.js';
import replicationRoute from './replicationRoute.js';
import { startRepair } from './repair.js';

const app = express();
// app.use(express.json()); // fine here: Master only receives small JSON, never file bytes
app.use(express.json({ limit: '5mb' }));
app.use('/api', uploadInit);
app.use('/api', complete);
app.use('/api', download);
app.use('/api', heartbeatRoute);
app.use('/api', replicationRoute);

const PORT = Number(process.env.PORT || 3000);

// Is the Master up, and can it reach the database?
app.get('/health', async (_req, res) => {
	try {
		const rows = await query('SELECT now() AS time');
		res.json({ ok: true, dbTime: rows[0].time });
	} catch (err) {
		console.error('health check failed:', err.message);
		res.status(503).json({ ok: false, error: 'database unreachable' });
	}
});

// List the storage nodes known to the system.
app.get('/api/admin/nodes', async (_req, res) => {
	try {
		const rows = await query(
			'SELECT id, address, status, last_heartbeat FROM nodes ORDER BY id'
		);
		res.json(rows);
	} catch (err) {
		console.error('listing nodes failed:', err.message);
		res.status(500).json({ error: 'could not list nodes' });
	}
});

app.listen(PORT, () => {
	console.log(`master listening on :${PORT}`);
	startNodeHealth();
	startRepair();
});