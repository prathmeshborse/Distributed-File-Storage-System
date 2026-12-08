import { signTicket } from '@dfs/common/tickets';

// Tell the TARGET node to fetch the chunk straight from the SOURCE node.
// The bytes never pass through the Master. Returns the target's signed receipt.
//   chunk:  { hash }
//   source: { node, address }     target: { node, address }
export async function copyChunk({ chunk, source, target }, secret, timeoutMs = 60000) {
  // Two short-lived tickets: permission for the target to store this chunk,
  // and permission for the target to read it from the source.
  const replicateTicket = signTicket({ op: 'replicate', hash: chunk.hash, node: target.node }, secret, 120);
  const sourceTicket = signTicket({ op: 'get', hash: chunk.hash, node: source.node }, secret, 120);

  let res;
  try {
    res = await fetch(`${target.address}/replicate/${chunk.hash}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${replicateTicket}` },
      body: JSON.stringify({ sourceUrl: `${source.address}/chunks/${chunk.hash}`, sourceTicket }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // The TARGET itself did not answer (down, unreachable, timed out). Trying another source
    // cannot help, so mark the error and let the repair cycle stop retrying this target.
    const e = new Error(err.cause?.code || err.message);
    e.targetUnreachable = true;
    throw e;
  }

  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.receipt) throw new Error(body.error || `HTTP ${res.status}`);
  return body.receipt;
}
