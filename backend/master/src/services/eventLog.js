import { randomUUID } from 'node:crypto';

// A small in-memory log of recent cluster events, for the UI's live event panel.
//
//   events.add('node.dead', { nodeId: 'node-3' });
//   events.since(41)  -> { bootId, latestId, events: [ { id: 42, at, type, ...data }, ... ] }
//
// The UI polls GET /api/admin/events?after=<last id it saw>. Only the newest `size` events are
// kept. Ids restart at 1 when the Master restarts, so every reply carries `bootId`: when it
// changes, the client forgets its last id and starts over.
export function createEventLog({ size = 1000, now = () => Date.now(), log = () => {} } = {}) {
  const bootId = randomUUID();
  const events = [];
  let nextId = 1;

  function add(type, data = {}) {
    const event = { id: nextId++, at: new Date(now()).toISOString(), type, ...data };
    events.push(event);
    if (events.length > size) events.splice(0, events.length - size);
    log(event);
    return event;
  }

  // Events with id > afterId, oldest first, at most `limit` of them.
  // An afterId from before a restart (larger than anything we have) returns everything.
  function since(afterId = 0, limit = 200) {
    const latestId = nextId - 1;
    const after = Number.isInteger(afterId) && afterId >= 0 && afterId <= latestId ? afterId : 0;
    const list = events.filter((e) => e.id > after).slice(0, limit);
    return { bootId, latestId, events: list };
  }

  return { bootId, add, since };
}
