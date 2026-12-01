import { createClient } from 'redis';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

// How long a heartbeat key lives. With a 5s heartbeat, 16s lets a node miss two beats in a row
// before it is considered gone (fewer false alarms, slightly slower detection).
export const HEARTBEAT_TTL_SECONDS = Number(process.env.HEARTBEAT_TTL_SECONDS || 16);

const client = createClient({
  url: REDIS_URL,
  // If Redis is down, fail the command immediately instead of queueing it for later.
  // The monitor treats a failure as "I do not know" and changes nothing.
  disableOfflineQueue: true,
  socket: { reconnectStrategy: (retries) => Math.min(retries * 200, 2000) },
});

// Redis emits an 'error' event on every failed reconnect. Print each distinct message once.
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

// Called when a heartbeat arrives. The key expires on its own if heartbeats stop.
export async function recordHeartbeat(nodeId, info) {
  await client.set(`heartbeat:${nodeId}`, JSON.stringify(info), { EX: HEARTBEAT_TTL_SECONDS });
}

// Which of these nodes currently have a live heartbeat key? Returns a Set of ids.
export async function getHeartbeats(nodeIds) {
  if (nodeIds.length === 0) return new Set();
  const values = await client.mGet(nodeIds.map((id) => `heartbeat:${id}`));
  return new Set(nodeIds.filter((_, i) => values[i] !== null));
}

export default client;