import { verifyTicket } from './tickets/ticket.js';

// A heartbeat is a ticket with operation 'heartbeat'. The 'hash' field has no meaning here,
// so both sides use this fixed label. Must match storage-node/src/heartbeat.js.
export const HEARTBEAT_SUBJECT = 'heartbeat';

// Is this heartbeat genuinely signed by (a holder of the secret claiming to be) this node?
// The ticket is short-lived, so a captured heartbeat stops working after a few seconds.
export function verifyHeartbeat(token, secret, nodeId, now = Date.now()) {
  return verifyTicket(token, secret, { op: 'heartbeat', hash: HEARTBEAT_SUBJECT, node: nodeId }, now);
}

// Decide which nodes must change status. Pure function: no database, no Redis, no clock.
//
//   nodes:     [{ id, status }]           what Postgres currently says
//   aliveIds:  Set of node ids that have a live heartbeat key in Redis
//   now, startedAt, warmupMs              the Master's own start time, to apply the warm-up
//
// Returns [{ id, from, to }] for the nodes whose status must change.
//
// Rules:
//   - alive + no heartbeat   -> dead      (but NOT during warm-up, see below)
//   - dead  + heartbeat      -> alive     (always)
//   - anything else          -> unchanged (including 'draining')
//
// Warm-up: right after the Master starts, Redis may be empty simply because heartbeats have not
// arrived yet. Declaring everyone dead then would be a self-inflicted outage.
export function decideStatusChanges({ nodes, aliveIds, now, startedAt, warmupMs }) {
  const inWarmup = now - startedAt < warmupMs;
  const changes = [];

  for (const node of nodes) {
    const hasHeartbeat = aliveIds.has(node.id);

    if (node.status === 'alive' && !hasHeartbeat && !inWarmup) {
      changes.push({ id: node.id, from: 'alive', to: 'dead' });
    } else if (node.status === 'dead' && hasHeartbeat) {
      changes.push({ id: node.id, from: 'dead', to: 'alive' });
    }
  }
  return changes;
}