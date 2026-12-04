import { query } from './db.js';
import { getHeartbeats } from './redis.js';
import { startMonitor } from './monitor.js';

// Starts the background loop that keeps the `nodes` table in line with the heartbeats.
// Postgres is written ONLY when a node's status changes (not on every heartbeat).
export function startNodeHealth() {
  return startMonitor({
    listNodes: () => query('SELECT id, status FROM nodes ORDER BY id'),
    getHeartbeats,
    setNodeStatus: (id, status) =>
      query(
        `UPDATE nodes
         SET status = $2::text,
             status_changed_at = now(),
             last_heartbeat = CASE WHEN $2::text = 'alive' THEN now() ELSE last_heartbeat END
         WHERE id = $1`,
        [id, status]
      ),
    intervalMs: Number(process.env.MONITOR_INTERVAL_MS || 3000),
    warmupMs: Number(process.env.WARMUP_MS || 20000),
  });
}