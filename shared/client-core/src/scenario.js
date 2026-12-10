import { uploadFile, CHUNK_SIZE } from './upload.js';
import { downloadFile } from './download.js';
import { masterApi, controllerApi } from './api.js';
import { memorySource, memorySink, randomBytes } from './memory.js';
import { sha256Hex } from './hash.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stop/start test: crash a storage node in the middle of an upload, bring it back,
// and check that the system behaves as designed.
//
//   1. upload a random file in slow motion
//   2. after `stopAfter` chunks, SIGKILL the node that holds the most of the next chunks
//   3. after `downFor` more chunks, start it again
//   4. check:
//      - the upload still succeeds (every chunk reached the write quorum)
//      - copies sent to the node while it was down failed
//      - later chunks were stored on the node again after the restart
//      - the repair loop brings every chunk back to full replication
//      - downloading gives back exactly the bytes that were uploaded
//
// Browser-safe: the same function will run behind the UI's "run scenario" button.
// `onStep(message, data)` reports progress; the result lists every check with pass/fail.
export async function runStopStartScenario({
  masterUrl,
  controllerUrl,
  sizeMiB = 60,
  streams = 2,
  chunkDelayMs = 1500,
  stopAfter = 3,
  downFor = 4,
  repairTimeoutMs = 120000,
  onStep = () => {},
  onUploadEvent = () => {},
}) {
  const master = masterApi(masterUrl);
  const controller = controllerApi(controllerUrl);
  const t0 = Date.now();
  const timeline = [];
  const step = (message, data = {}) => {
    const at = Number(((Date.now() - t0) / 1000).toFixed(1));
    timeline.push({ at, message, ...data });
    onStep(`${String(at).padStart(5)}s  ${message}`, data);
  };
  const checks = [];
  const check = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });

  // ----- preconditions: everything up -----
  const health = await master.health().catch(() => null);
  if (!health?.ok) throw new Error(`Master is not reachable at ${masterUrl}`);
  const procs = await controller.nodes().catch(() => null);
  if (!procs?.ok) throw new Error(`cluster controller is not reachable at ${controllerUrl} (npm run nodes)`);
  for (const p of procs.body.filter((n) => n.state === 'stopped')) {
    step(`${p.id} is stopped, starting it first`);
    await controller.start(p.id);
  }
  step('waiting until the Master sees all nodes alive');
  for (let i = 0; ; i++) {
    const nodes = (await master.nodes()).body;
    if (Array.isArray(nodes) && nodes.every((n) => n.status === 'alive')) break;
    if (i > 60) throw new Error('not every node became alive within 30 s');
    await sleep(500);
  }

  // ----- the upload, with the stop and start driven by its events -----
  const totalChunks = Math.ceil((sizeMiB * 1024 * 1024) / CHUNK_SIZE);
  if (totalChunks < stopAfter + downFor + 2) {
    throw new Error(`file too small: need at least ${stopAfter + downFor + 2} chunks`);
  }
  const bytes = randomBytes(sizeMiB * 1024 * 1024);
  const originalHash = await sha256Hex(bytes);
  step(
    `uploading ${sizeMiB} MiB (${totalChunks} chunks), ${streams} streams, ${chunkDelayMs} ms slow motion`
  );

  let plan = null;
  let victim = null;
  let stoppedAt = null;
  let startedAt = null;
  let chunksDone = 0;
  let action = Promise.resolve();
  const failedOnVictim = [];
  const storedOnVictimAfterRestart = [];

  function pickVictim() {
    // The node planned for the most chunks in the window when it will be down.
    const count = new Map();
    for (const c of plan.chunks.slice(stopAfter, stopAfter + downFor + 1)) {
      for (const n of c.nodes) count.set(n, (count.get(n) || 0) + 1);
    }
    const later = (n) => plan.chunks.slice(stopAfter + downFor + 1).filter((c) => c.nodes.includes(n)).length;
    return [...count.entries()].sort((a, b) => b[1] - a[1] || later(b[0]) - later(a[0]))[0][0];
  }

  function onEvent(e) {
    onUploadEvent(e);
    if (e.type === 'planned') {
      plan = e;
      victim = pickVictim();
      step(`plan received (file ${e.fileId}); the node to crash will be ${victim}`, { victim });
    }
    if (e.type === 'replica-failed' && e.node === victim) failedOnVictim.push(e.index);
    if (e.type === 'replica-stored' && e.node === victim && startedAt !== null) {
      storedOnVictimAfterRestart.push(e.index);
    }
    if (e.type !== 'chunk-done') return;
    chunksDone++;

    if (chunksDone === stopAfter) {
      action = action.then(async () => {
        const r = await controller.stop(victim);
        stoppedAt = Date.now();
        step(`STOP ${victim} (SIGKILL)`, { state: r.body.state });
      });
    }
    if (chunksDone === stopAfter + downFor) {
      action = action.then(async () => {
        const r = await controller.start(victim);
        startedAt = Date.now();
        step(`START ${victim}`, { state: r.body.state });
      });
    }
  }

  let upload;
  let uploadError = null;
  try {
    upload = await uploadFile({
      masterUrl,
      source: memorySource('stop-start-scenario.bin', bytes),
      streams,
      chunkDelayMs,
      onEvent,
    });
  } catch (err) {
    uploadError = err;
  }
  await action;
  // Never leave the node down, even if the upload went wrong.
  if (victim && startedAt === null) {
    await controller.start(victim).catch(() => {});
    startedAt = Date.now();
  }

  check(
    'upload succeeded while a node crashed',
    !uploadError,
    uploadError?.message ?? `HTTP ${upload.completeStatus}`
  );
  if (uploadError) return { pass: false, checks, timeline, victim };
  step(`upload complete: ${upload.underReplicatedChunks} chunk(s) under-replicated`);

  check(
    `copies sent to ${victim} while it was down failed`,
    failedOnVictim.length > 0,
    `failed chunks: ${[...new Set(failedOnVictim)].sort((a, b) => a - b).join(', ') || 'none'}`
  );
  check(
    `${victim} stored later chunks after its restart`,
    storedOnVictimAfterRestart.length > 0,
    `chunks: ${[...new Set(storedOnVictimAfterRestart)].sort((a, b) => a - b).join(', ') || 'none'}`
  );
  check(
    'the Master reported the missing copies',
    upload.underReplicatedChunks > 0,
    `${upload.underReplicatedChunks} under-replicated chunk(s)`
  );

  // ----- wait for the repair loop -----
  step('waiting for the repair loop to restore every chunk to full replication');
  const repairStart = Date.now();
  let file = null;
  while (Date.now() - repairStart < repairTimeoutMs) {
    file = (await master.file(upload.fileId)).body;
    if (file.chunkHealth?.healthy === file.totalChunks) break;
    await sleep(1000);
  }
  const repaired = file?.chunkHealth?.healthy === file?.totalChunks;
  const repairSeconds = Number(((Date.now() - repairStart) / 1000).toFixed(1));
  check(
    'repair restored every chunk to full replication',
    repaired,
    repaired
      ? `after ${repairSeconds}s`
      : `still ${JSON.stringify(file?.chunkHealth)} after ${repairSeconds}s`
  );
  if (repaired) step(`all ${file.totalChunks} chunks have ${file.replicas} healthy copies`);

  // Repair events for this file's chunks, from the Master's event log.
  const chunkIds = new Set((file?.chunks ?? []).map((c) => c.chunkId));
  const repairEvents = (await master.events(0)).body.events.filter(
    (e) => e.type === 'repair.copied' && chunkIds.has(e.chunkId)
  );
  check(
    'the event log recorded the repair copies',
    repairEvents.length >= upload.underReplicatedChunks,
    repairEvents.map((e) => `#${e.chunkIndex} ${e.from}->${e.to}`).join(', ') || 'none'
  );

  // ----- read it back -----
  const downloaded = await downloadFile({
    masterUrl,
    fileId: upload.fileId,
    sink: memorySink(bytes.length),
    streams: 4,
  });
  const sameBytes = (await sha256Hex(downloaded.output)) === originalHash;
  check('download returns exactly the uploaded bytes', sameBytes, `sha256 ${originalHash.slice(0, 16)}...`);

  const pass = checks.every((c) => c.pass);
  step(pass ? 'scenario PASSED' : 'scenario FAILED');
  return {
    pass,
    checks,
    timeline,
    victim,
    fileId: upload.fileId,
    nodeDownSeconds: stoppedAt && startedAt ? Number(((startedAt - stoppedAt) / 1000).toFixed(1)) : null,
    repairSeconds,
  };
}
