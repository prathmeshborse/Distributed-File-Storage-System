import { statfs } from 'node:fs/promises';
import { signTicket } from './ticket.js';

// Must match master/src/heartbeat.js
const HEARTBEAT_SUBJECT = 'heartbeat';
const HEARTBEAT_TICKET_TTL_SECONDS = 10; // a captured heartbeat is useless after this

// Every `intervalMs`, tell the Master "I am alive", signed with the shared secret.
// If the Master is unreachable, keep trying quietly: the node itself works fine without it.
export function startHeartbeat({ nodeId, secret, masterUrl, intervalMs = 5000, dataDir, log = console.log }) {
  let failing = false; // log a failure once, and the recovery once, not every 5 seconds

  async function beat() {
    try {
      // Free disk space is a useful extra for later (load-aware placement). Best effort only.
      let freeBytes = null;
      try {
        const s = await statfs(dataDir);
        freeBytes = Number(s.bavail) * Number(s.bsize);
      } catch {
        // ignore: the heartbeat is still valid without it
      }

      const ticket = signTicket(
        { op: 'heartbeat', hash: HEARTBEAT_SUBJECT, node: nodeId },
        secret,
        HEARTBEAT_TICKET_TTL_SECONDS
      );

      const res = await fetch(`${masterUrl}/api/internal/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ticket}` },
        body: JSON.stringify({ nodeId, freeBytes }),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new Error(`Master replied HTTP ${res.status}`);

      if (failing) {
        failing = false;
        log('heartbeat: Master reachable again');
      }
    } catch (err) {
      if (!failing) {
        failing = true;
        log(`heartbeat: failed (${err.cause?.code || err.message}). Will keep trying.`);
      }
    }
  }

  beat(); // send one immediately, then on a timer
  const timer = setInterval(beat, intervalMs);
  timer.unref?.();
  return { beat, stop: () => clearInterval(timer) };
}