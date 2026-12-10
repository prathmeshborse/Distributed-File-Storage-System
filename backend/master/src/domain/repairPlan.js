// Decide which chunks need extra copies, where to copy them from, and where to put them.
// Pure function: no database, no network, no clock. Everything comes in as arguments.
//
//   chunks:       [{ chunkId, index, hash, size, copies: [{ node, status, nodeStatus, address, deadForSeconds }] }]
//                 `copies` has EVERY location row for the chunk (committed, pending or lost).
//   aliveNodes:   [{ id, address }]
//   placementFor: (hash) => [node ids in the ring's preference order, alive nodes only]
//   replicas:     how many copies each chunk should have (3)
//   graceSeconds: a node that died less than this long ago is expected to come back,
//                 so its copies still count and we do not copy yet.
//   avoidNodes:   nodes that just stopped answering (not yet marked dead). They are never chosen
//                 as a target or a source, but their copies still count, so we do not create extra
//                 replicas during the few seconds before the Master notices.
//
// Returns { plans, skipped }.
export function planRepairs({
  chunks,
  aliveNodes,
  placementFor,
  replicas,
  graceSeconds,
  avoidNodes = new Set(),
}) {
  const addressOf = new Map(aliveNodes.map((n) => [n.id, n.address]));
  const plans = [];
  const skipped = [];

  for (const chunk of chunks) {
    // Copies we can actually read from right now.
    const sources = [];
    // Copies we cannot use right now but expect to return: nodes that died recently,
    // or nodes that stopped answering a moment ago.
    let recentlyDead = 0;

    for (const copy of chunk.copies) {
      if (copy.status !== 'committed') continue; // pending and lost rows are not copies
      if (copy.nodeStatus === 'alive' && avoidNodes.has(copy.node)) {
        recentlyDead++;
      } else if (copy.nodeStatus === 'alive') {
        sources.push({ node: copy.node, address: copy.address });
      } else if (copy.nodeStatus === 'dead' && copy.deadForSeconds <= graceSeconds) {
        recentlyDead++;
      }
    }

    const effective = sources.length + recentlyDead;
    if (effective >= replicas) continue; // healthy, or still inside the grace period

    if (sources.length === 0) {
      skipped.push({ chunkId: chunk.chunkId, index: chunk.index, reason: 'no live copy to copy from' });
      continue;
    }

    const need = replicas - effective;

    // A node that already has ANY row for this chunk cannot be a target
    // (it would break the unique (chunk, node) rule, or it is a node we are replacing).
    const holders = new Set(chunk.copies.map((c) => c.node));
    const targets = [];
    for (const id of placementFor(chunk.hash)) {
      if (targets.length >= need) break;
      if (holders.has(id) || avoidNodes.has(id) || !addressOf.has(id)) continue;
      targets.push({ node: id, address: addressOf.get(id) });
    }

    if (targets.length === 0) {
      skipped.push({ chunkId: chunk.chunkId, index: chunk.index, reason: 'no eligible node to copy to' });
      continue;
    }

    plans.push({
      chunkId: chunk.chunkId,
      index: chunk.index,
      hash: chunk.hash,
      size: chunk.size,
      need,
      sources,
      targets,
      shortBy: need - targets.length, // > 0 means we could not find enough nodes this time
    });
  }

  return { plans, skipped };
}
