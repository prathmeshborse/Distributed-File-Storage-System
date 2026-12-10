import express from 'express';
import { cors } from '@dfs/common/http';
import { createUploadRouter } from './routes/upload.js';
import { createFilesRouter } from './routes/files.js';
import { createHeartbeatRouter } from './routes/heartbeat.js';
import { createAdminRouter } from './routes/admin.js';

// Builds the Master's HTTP API. Everything it talks to is passed in:
//   db          PostgreSQL (infra/db.js)
//   heartbeats  heartbeat keys in Redis (infra/redis.js)
//   events      the in-memory event log (services/eventLog.js)
//   config      settings (config.js)
// The full endpoint list is in docs/api.md.
export function createApp(deps) {
  const app = express();

  app.use(cors({ origin: deps.config.corsOrigin }));
  // The Master only ever receives small JSON (chunk lists, receipts), never file bytes.
  app.use(express.json({ limit: '5mb' }));

  // Is the Master up, and can it reach the database?
  app.get('/health', async (_req, res) => {
    try {
      const rows = await deps.db.query('SELECT now() AS time');
      res.json({ ok: true, dbTime: rows[0].time });
    } catch (err) {
      console.error('health check failed:', err.message);
      res.status(503).json({ ok: false, error: 'database unreachable' });
    }
  });

  app.use('/api', createUploadRouter(deps));
  app.use('/api', createFilesRouter(deps));
  app.use('/api', createHeartbeatRouter(deps));
  app.use('/api', createAdminRouter(deps));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'no such endpoint' }));

  // Malformed JSON bodies and other errors from middleware: answer in JSON, not an HTML page.
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error('request failed:', err.message);
    res.status(status).json({ error: status >= 500 ? 'internal error' : err.message });
  });

  return app;
}
