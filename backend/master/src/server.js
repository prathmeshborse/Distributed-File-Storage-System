import { config } from './config.js';
import { createDb } from './infra/db.js';
import { createHeartbeatStore } from './infra/redis.js';
import { createEventLog } from './services/eventLog.js';
import { startNodeHealth } from './services/nodeHealth.js';
import { startRepair } from './services/repair.js';
import { createApp } from './app.js';

// Wiring only: connect the pieces, start the HTTP server and the two background loops.

const db = createDb(config.databaseUrl);
const heartbeats = createHeartbeatStore({ url: config.redisUrl, ttlSeconds: config.heartbeatTtlSeconds });
const events = createEventLog({ size: config.eventLogSize });
const deps = { db, heartbeats, events, config };

const app = createApp(deps);

const server = app.listen(config.port, () => {
  console.log(
    `master listening on :${config.port} (replicas ${config.replicas}, write quorum ${config.writeQuorum})`
  );
  startNodeHealth(deps); // heartbeats in Redis -> node status in PostgreSQL
  startRepair(deps); // under-replicated chunks -> new copies
});

// Ctrl+C: stop accepting requests, then close the connections.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close();
    Promise.allSettled([db.close(), heartbeats.close()]).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
