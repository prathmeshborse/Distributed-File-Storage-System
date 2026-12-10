import { envReader, DEV_SECRET } from '@dfs/common/env';
import { FIRST_NODE_PORT, MASTER_PORT } from '@dfs/common/cluster';

// Every storage-node setting, read once and checked at startup.
// The cluster controller (npm run nodes) sets PORT, NODE_ID and DATA_DIR for each node.
export function loadConfig(source = process.env) {
  const env = envReader(source);

  const config = {
    port: env.int('PORT', FIRST_NODE_PORT, { min: 1, max: 65535 }),
    nodeId: env.str('NODE_ID', 'node-1', { pattern: /^[a-z0-9][a-z0-9-]{0,63}$/ }),
    masterUrl: env.str('MASTER_URL', `http://127.0.0.1:${MASTER_PORT}`),
    dataDir: env.str('DATA_DIR', './data'),
    corsOrigin: env.str('CORS_ORIGIN', '*'),
    ticketSecret: env.str('TICKET_SECRET', DEV_SECRET),

    // Refuse chunks larger than this, so nobody can fill the disk with one endless request.
    maxChunkBytes: env.int('MAX_CHUNK_BYTES', 16 * 1024 * 1024, { min: 1024 }),
    // Flush every chunk to the physical disk before answering. Set to false only for benchmarks.
    fsync: env.bool('FSYNC', true),
    heartbeatIntervalMs: env.int('HEARTBEAT_INTERVAL_MS', 5000, { min: 100 }),
  };

  env.require(config.ticketSecret.length >= 8, 'TICKET_SECRET must be at least 8 characters');
  env.check(`storage node ${config.nodeId}`);

  return Object.freeze(config);
}

export const config = loadConfig();
