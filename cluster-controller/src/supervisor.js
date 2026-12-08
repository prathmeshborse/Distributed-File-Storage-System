// Keeps track of the storage-node processes: starts them, kills them, remembers how they ended.
//
// The outside world is passed in, so tests can use fake processes:
//   launch(node)        -> a child-process-like object: { pid, kill(signal), on('exit'), stdout, stderr }
//   checkHealth(node)   -> resolves true when the node answers GET /health
//
// A node is in one of three states:
//   stopped    no process
//   starting   process launched, not answering /health yet
//   running    process answering /health
export function createSupervisor({
  nodes,
  launch,
  checkHealth,
  readyTimeoutMs = 10000,
  readyPollMs = 100,
  logLines = 200,
  now = () => Date.now(),
  log = console.log,
}) {
  const states = new Map(
    nodes.map((n) => [
      n.id,
      {
        node: n,
        state: 'stopped',
        child: null,
        pid: null,
        startedAt: null,
        stoppedAt: null,
        lastExit: null, // { code, signal, at, by }
        starts: 0,
        lines: [], // the node's recent output, newest last
        killRequestedBy: null,
      },
    ])
  );

  const iso = (t) => (t === null ? null : new Date(t).toISOString());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function find(id) {
    const s = states.get(id);
    if (!s) {
      const err = new Error(`unknown node ${id}`);
      err.status = 404;
      throw err;
    }
    return s;
  }

  function view(s) {
    return {
      id: s.node.id,
      port: s.node.port,
      address: s.node.address,
      state: s.state,
      pid: s.pid,
      startedAt: iso(s.startedAt),
      stoppedAt: iso(s.stoppedAt),
      uptimeSeconds: s.state === 'stopped' ? null : Math.round((now() - s.startedAt) / 1000),
      starts: s.starts,
      lastExit: s.lastExit,
    };
  }

  function remember(s, text) {
    for (const line of String(text).split('\n')) {
      if (line.trim() === '') continue;
      s.lines.push(line);
      log(`[${s.node.id}] ${line}`);
    }
    if (s.lines.length > logLines) s.lines.splice(0, s.lines.length - logLines);
  }

  async function start(id) {
    const s = find(id);
    if (s.state !== 'stopped') {
      const err = new Error(`${id} is already ${s.state}`);
      err.status = 409;
      throw err;
    }

    const child = launch(s.node);
    s.child = child;
    s.pid = child.pid ?? null;
    s.state = 'starting';
    s.startedAt = now();
    s.stoppedAt = null;
    s.starts++;
    s.killRequestedBy = null;

    child.stdout?.on('data', (d) => remember(s, d));
    child.stderr?.on('data', (d) => remember(s, d));
    child.on('exit', (code, signal) => {
      if (s.child !== child) return; // an older process we already forgot about
      s.state = 'stopped';
      s.child = null;
      s.pid = null;
      s.stoppedAt = now();
      s.lastExit = { code, signal, at: iso(s.stoppedAt), by: s.killRequestedBy ?? 'itself' };
      if (s.killRequestedBy === null) log(`[${id}] exited on its own (code ${code}, signal ${signal})`);
    });

    // Wait until it answers, or until it dies trying (for example: port already in use).
    const deadline = now() + readyTimeoutMs;
    while (now() < deadline) {
      if (s.child !== child) break; // it exited
      if (await checkHealth(s.node).catch(() => false)) {
        if (s.child === child) s.state = 'running';
        break;
      }
      await sleep(readyPollMs);
    }
    if (s.child === child && s.state === 'starting') {
      log(`[${id}] did not answer /health within ${readyTimeoutMs / 1000}s (still starting)`);
    }
    return view(s);
  }

  // SIGKILL (the default) is a crash: no cleanup, no goodbye. Exactly what failure detection is for.
  async function stop(id, signal = 'SIGKILL', by = 'controller') {
    const s = find(id);
    if (s.state === 'stopped' || !s.child) {
      const err = new Error(`${id} is already stopped`);
      err.status = 409;
      throw err;
    }
    const child = s.child;
    s.killRequestedBy = by;
    const exited = new Promise((resolve) => child.on('exit', resolve));
    child.kill(signal);
    await Promise.race([exited, sleep(5000)]);
    return view(s);
  }

  async function stopAll(signal = 'SIGTERM') {
    const running = [...states.values()].filter((s) => s.child);
    await Promise.all(running.map((s) => stop(s.node.id, signal, 'shutdown').catch(() => {})));
  }

  return {
    list: () => [...states.values()].map(view),
    get: (id) => view(find(id)),
    logs: (id) => [...find(id).lines],
    start,
    stop,
    startAll: () => Promise.all(nodes.map((n) => start(n.id).catch((err) => log(err.message)))),
    stopAll,
  };
}
