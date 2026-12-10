import { decideStatusChanges } from '../domain/heartbeat.js';

// Periodically compares "who has a live heartbeat in Redis" with "what Postgres says"
// and updates Postgres ONLY when a node's status actually changes.
//
// All outside things are passed in, so the logic can be tested without Redis or Postgres:
//   listNodes()           -> [{ id, status }]
//   getHeartbeats(ids)    -> Set of node ids with a live heartbeat
//   setNodeStatus(id, to) -> writes the new status
//   onChange({ id, from, to }) -> optional, called after each status change (the event log uses it)
export function startMonitor({
  listNodes,
  getHeartbeats,
  setNodeStatus,
  intervalMs = 3000,
  warmupMs = 20000,
  now = () => Date.now(),
  log = console.log,
  onChange = () => {},
}) {
  const startedAt = now();
  let running = false;
  let readFailing = false; // so a long Redis outage logs once, not every 3 seconds

  async function tick() {
    if (running) return []; // never let two checks overlap
    running = true;
    try {
      // FAIL STATIC: if we cannot read the state, we do not know anything,
      // so we change nothing. "Redis is down" is not the same as "every node is dead".
      let nodes;
      let aliveIds;
      try {
        nodes = await listNodes();
        aliveIds = await getHeartbeats(nodes.map((n) => n.id));
        if (readFailing) {
          readFailing = false;
          log('monitor: state readable again, resuming checks');
        }
      } catch (err) {
        if (!readFailing) {
          readFailing = true;
          log(`monitor: cannot read state (${err.message}). Changing nothing until it is back.`);
        }
        return [];
      }

      const changes = decideStatusChanges({ nodes, aliveIds, now: now(), startedAt, warmupMs });
      for (const change of changes) {
        await setNodeStatus(change.id, change.to);
        log(`monitor: ${change.id} ${change.from} -> ${change.to}`);
        onChange(change);
      }
      return changes;
    } catch (err) {
      log(`monitor: check failed (${err.message})`);
      return [];
    } finally {
      running = false;
    }
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
