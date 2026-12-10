import { startMonitor } from './monitor.js';

// Starts the background loop that keeps the `nodes` table in line with the heartbeats in Redis.
// PostgreSQL is written ONLY when a node's status changes, never on every heartbeat.
export function startNodeHealth({ db, heartbeats, config, events }) {
  return startMonitor({
    listNodes: () => db.query('SELECT id, status FROM nodes ORDER BY id'),
    getHeartbeats: heartbeats.aliveIds,
    setNodeStatus: (id, status) =>
      db.query(
        `UPDATE nodes
         SET status = $2::text,
             status_changed_at = now(),
             last_heartbeat = CASE WHEN $2::text = 'alive' THEN now() ELSE last_heartbeat END
         WHERE id = $1`,
        [id, status]
      ),
    onChange: ({ id, from, to }) => events.add(`node.${to}`, { nodeId: id, from, to }),
    intervalMs: config.monitorIntervalMs,
    warmupMs: config.warmupMs,
  });
}
