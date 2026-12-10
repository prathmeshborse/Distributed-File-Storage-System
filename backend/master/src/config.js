import { envReader, DEV_SECRET } from '@dfs/common/env';
import { MASTER_PORT, NODE_COUNT } from '@dfs/common/cluster';

// Every Master setting, read once and checked at startup.
// To change one, set the environment variable, e.g.  REPLICAS=2 WRITE_QUORUM=1 npm run master
export function loadConfig(source = process.env) {
  const env = envReader(source);

  const config = {
    port: env.int('PORT', MASTER_PORT, { min: 1, max: 65535 }),
    databaseUrl: env.str('DATABASE_URL', 'postgres://postgres:dfs@localhost:5432/dfs'),
    redisUrl: env.str('REDIS_URL', 'redis://localhost:6379'),
    corsOrigin: env.str('CORS_ORIGIN', '*'),

    // Shared with the storage nodes: signs tickets, checks receipts and heartbeats.
    ticketSecret: env.str('TICKET_SECRET', DEV_SECRET),
    ticketTtlSeconds: env.int('TICKET_TTL_SECONDS', 300, { min: 10, max: 86400 }),

    // Every chunk gets `replicas` copies; an upload succeeds once `writeQuorum` of them are confirmed.
    replicas: env.int('REPLICAS', 3, { min: 1, max: NODE_COUNT }),
    writeQuorum: env.int('WRITE_QUORUM', 2, { min: 1, max: NODE_COUNT }),

    // Failure detection. A node beats every 5s; its Redis key lives this long, so it may
    // miss two beats in a row before it counts as gone.
    heartbeatTtlSeconds: env.int('HEARTBEAT_TTL_SECONDS', 16, { min: 2, max: 3600 }),
    monitorIntervalMs: env.int('MONITOR_INTERVAL_MS', 3000, { min: 100 }),
    // Right after the Master starts, nobody has sent a heartbeat yet: do not declare deaths.
    warmupMs: env.int('WARMUP_MS', 20000, { min: 0 }),

    // Repair. A node that died less than `repairGraceSeconds` ago is expected back, so its copies still count.
    repairGraceSeconds: env.int('REPAIR_GRACE_SECONDS', 60, { min: 0 }),
    repairMaxCopies: env.int('REPAIR_MAX_COPIES', 10, { min: 1 }), // per pass, so repair cannot starve uploads
    repairIntervalMs: env.int('REPAIR_INTERVAL_MS', 5000, { min: 100 }),

    // How many recent events /api/admin/events keeps in memory.
    eventLogSize: env.int('EVENT_LOG_SIZE', 1000, { min: 10, max: 100000 }),
  };

  env.require(
    config.writeQuorum <= config.replicas,
    `WRITE_QUORUM (${config.writeQuorum}) cannot be larger than REPLICAS (${config.replicas}): no upload could ever succeed`
  );
  env.require(config.ticketSecret.length >= 8, 'TICKET_SECRET must be at least 8 characters');
  env.check('master');

  return Object.freeze(config);
}

export const config = loadConfig();
