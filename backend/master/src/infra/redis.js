import { createClient } from 'redis';

// Heartbeats live in Redis as one expiring key per node: heartbeat:<nodeId> -> { at, freeBytes }.
// If a node stops beating, its key simply disappears after `ttlSeconds`.
// Redis holds only this soft state: if it is wiped, it refills within one heartbeat interval.
export function createHeartbeatStore({ url, ttlSeconds }) {
  const client = createClient({
    url,
    // If Redis is down, fail the command immediately instead of queueing it for later.
    // The monitor treats a failure as "I do not know" and changes nothing.
    disableOfflineQueue: true,
    socket: { reconnectStrategy: (retries) => Math.min(retries * 200, 2000) },
  });

  // Redis emits 'error' on every failed reconnect. Print each distinct message once.
  let lastError = '';
  client.on('error', (err) => {
    const msg = err.message || err.code || String(err);
    if (msg !== lastError) {
      lastError = msg;
      console.error(`redis: ${msg}`);
    }
  });
  client.on('ready', () => {
    lastError = '';
    console.log('redis: connected');
  });

  // Do not block server start-up on Redis.
  client.connect().catch((err) => console.error(`redis: initial connect failed (${err.message})`));

  const key = (nodeId) => `heartbeat:${nodeId}`;

  // Called when a heartbeat arrives.
  async function record(nodeId, info) {
    await client.set(key(nodeId), JSON.stringify(info), { EX: ttlSeconds });
  }

  // Map of nodeId -> { at, freeBytes } for the nodes that have a live key (others are missing).
  async function read(nodeIds) {
    const result = new Map();
    if (nodeIds.length === 0) return result;
    const values = await client.mGet(nodeIds.map(key));
    nodeIds.forEach((id, i) => {
      if (values[i] === null) return;
      try {
        result.set(id, JSON.parse(values[i]));
      } catch {
        result.set(id, {});
      }
    });
    return result;
  }

  // Set of node ids that currently have a live heartbeat key.
  async function aliveIds(nodeIds) {
    return new Set((await read(nodeIds)).keys());
  }

  return { client, record, read, aliveIds, close: () => client.quit().catch(() => {}) };
}
