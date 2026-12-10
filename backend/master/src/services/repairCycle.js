import { planRepairs } from '../domain/repairPlan.js';

// Start the sources list at a different place for each chunk, so one healthy node
// is not asked to serve every copy. Order after that is unchanged, so fallback still works.
function rotate(list, by) {
  if (list.length < 2) return list;
  const start = by % list.length;
  return [...list.slice(start), ...list.slice(0, start)];
}

// One pass of the repair loop. All outside actions are passed in, so it can be tested with fakes:
//   findCandidates()        -> chunks that look under-replicated (see repairPlan.js for the shape)
//   getAliveNodes()         -> [{ id, address }]
//   makePlacement(alive)    -> (hash) => preferred node ids, in ring order
//   copyChunk({chunk, source, target}) -> receipt string (throws if the copy failed)
//   verifyReceipt(receipt, hash, nodeId) -> true / false
//   recordCopy(chunkId, nodeId)          -> saves the new committed copy
//   onEvent(event)                       -> optional, told about every copy that succeeded or failed
export async function runRepairCycle({
  findCandidates,
  getAliveNodes,
  makePlacement,
  copyChunk,
  verifyReceipt,
  recordCopy,
  replicas = 3,
  graceSeconds = 60,
  maxCopies = 10, // throttle: never copy more than this many chunks per pass
  avoidNodes = new Set(), // nodes that recently stopped answering
  log = () => {},
  onEvent = () => {},
}) {
  const summary = {
    planned: 0,
    copied: 0,
    failed: 0,
    deferred: 0,
    unreachableTargets: [],
    skipped: [],
    error: null,
  };
  const avoid = new Set(avoidNodes); // grows during this pass if a target stops answering

  // FAIL STATIC: if we cannot read the state, change nothing.
  let chunks;
  let aliveNodes;
  try {
    chunks = await findCandidates();
    aliveNodes = await getAliveNodes();
  } catch (err) {
    summary.error = err.message;
    return summary;
  }

  const { plans, skipped } = planRepairs({
    chunks,
    aliveNodes,
    placementFor: makePlacement(aliveNodes),
    replicas,
    graceSeconds,
    avoidNodes: avoid,
  });
  summary.planned = plans.length;
  summary.skipped = skipped;

  for (const plan of plans) {
    for (const target of plan.targets) {
      if (summary.copied >= maxCopies) return summary;

      // This target stopped answering earlier in this pass: do not waste more attempts on it.
      if (avoid.has(target.node)) {
        summary.deferred++;
        continue;
      }

      let done = false;
      let targetDown = false;
      for (const source of rotate(plan.sources, plan.index)) {
        try {
          const receipt = await copyChunk({ chunk: plan, source, target });
          // Never record a copy we cannot prove: the receipt must be signed by the target node.
          if (!verifyReceipt(receipt, plan.hash, target.node)) {
            throw new Error('target returned an invalid receipt');
          }
          await recordCopy(plan.chunkId, target.node);
          summary.copied++;
          done = true;
          log(
            `repair: chunk ${plan.index} (${plan.hash.slice(0, 8)}) copied ${source.node} -> ${target.node}`
          );
          onEvent({
            type: 'repair.copied',
            chunkId: plan.chunkId,
            chunkIndex: plan.index,
            hash: plan.hash,
            from: source.node,
            to: target.node,
          });
          break;
        } catch (err) {
          log(`repair: chunk ${plan.index}: ${source.node} -> ${target.node} failed (${err.message})`);
          onEvent({
            type: 'repair.failed',
            chunkId: plan.chunkId,
            chunkIndex: plan.index,
            hash: plan.hash,
            from: source.node,
            to: target.node,
            reason: err.message,
          });
          if (err.targetUnreachable) {
            // The target itself is down, so no other source can help. Stop and avoid it.
            targetDown = true;
            avoid.add(target.node);
            if (!summary.unreachableTargets.includes(target.node))
              summary.unreachableTargets.push(target.node);
            break;
          }
        }
      }
      if (!done) {
        if (targetDown) summary.deferred++;
        else summary.failed++;
      }
    }
  }
  return summary;
}

// Runs a repair pass every `intervalMs`. Never lets two passes overlap, and logs
// repeated problems once instead of every few seconds.
export function startRepairLoop({
  intervalMs = 5000,
  avoidMs = 30000, // how long to avoid a node that stopped answering
  now = () => Date.now(),
  log = console.log,
  ...deps
}) {
  let running = false;
  let errorLogged = false;
  const loggedSkips = new Set();
  const avoidUntil = new Map(); // node id -> time until which it is avoided

  async function tick() {
    if (running) return null;
    running = true;
    try {
      const t = now();
      for (const [node, until] of avoidUntil) if (until <= t) avoidUntil.delete(node);

      const summary = await runRepairCycle({ ...deps, log, avoidNodes: new Set(avoidUntil.keys()) });

      for (const node of summary.unreachableTargets) {
        if (!avoidUntil.has(node))
          log(`repair: ${node} is not answering, avoiding it for ${avoidMs / 1000}s`);
        avoidUntil.set(node, t + avoidMs);
      }

      if (summary.error) {
        if (!errorLogged) {
          errorLogged = true;
          log(`repair: cannot read state (${summary.error}). Changing nothing until it is back.`);
        }
        return summary;
      }
      if (errorLogged) {
        errorLogged = false;
        log('repair: state readable again, resuming');
      }

      // Log each "cannot repair this chunk" problem once, and forget it when it is gone.
      const keys = new Set(summary.skipped.map((s) => `${s.chunkId}:${s.reason}`));
      for (const s of summary.skipped) {
        const key = `${s.chunkId}:${s.reason}`;
        if (!loggedSkips.has(key)) {
          loggedSkips.add(key);
          log(`repair: chunk ${s.index} cannot be repaired right now (${s.reason})`);
        }
      }
      for (const key of [...loggedSkips]) if (!keys.has(key)) loggedSkips.delete(key);

      if (summary.copied > 0 || summary.failed > 0 || summary.deferred > 0) {
        const postponed = summary.deferred > 0 ? `, ${summary.deferred} postponed` : '';
        log(`repair: pass done, ${summary.copied} copied, ${summary.failed} failed${postponed}`);
      }
      return summary;
    } catch (err) {
      log(`repair: pass failed (${err.message})`);
      return null;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
