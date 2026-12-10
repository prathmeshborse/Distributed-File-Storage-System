// The controller with fake processes: no real storage nodes are started.
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { test, done } from '@dfs/common/testing';
import { createSupervisor } from '../src/supervisor.js';
import { createControllerHandler } from '../src/app.js';

console.log('\nCluster controller tests\n');

const NODES = [
  { id: 'node-1', port: 4001, address: 'http://n1' },
  { id: 'node-2', port: 4002, address: 'http://n2' },
];

// A fake child process. kill() makes it exit like a real one would.
let nextPid = 100;
function fakeProcess({ crashOnStart = false } = {}) {
  const p = new EventEmitter();
  p.pid = nextPid++;
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  p.signals = [];
  p.kill = (signal) => {
    p.signals.push(signal);
    setImmediate(() => p.emit('exit', null, signal));
  };
  if (crashOnStart) {
    setImmediate(() => {
      p.stderr.emit('data', 'Error: listen EADDRINUSE :::4001\n');
      p.emit('exit', 1, null);
    });
  }
  return p;
}

function setup({ healthy = () => true, crash = false } = {}) {
  const launched = [];
  const supervisor = createSupervisor({
    nodes: NODES,
    launch: (node) => {
      const p = fakeProcess({ crashOnStart: crash });
      launched.push({ node: node.id, p });
      return p;
    },
    checkHealth: async (node) => healthy(node),
    readyTimeoutMs: 200,
    readyPollMs: 10,
    log: () => {},
  });
  return { supervisor, launched };
}

test('everything starts stopped', () => {
  const { supervisor } = setup();
  assert.deepEqual(
    supervisor.list().map((n) => n.state),
    ['stopped', 'stopped']
  );
});

test('start waits for /health, then the node is running', async () => {
  const { supervisor } = setup();
  const n = await supervisor.start('node-1');
  assert.equal(n.state, 'running');
  assert.equal(typeof n.pid, 'number');
  assert.equal(n.starts, 1);
});

test('stop sends SIGKILL by default and records how the node ended', async () => {
  const { supervisor, launched } = setup();
  await supervisor.start('node-1');
  const n = await supervisor.stop('node-1');
  assert.deepEqual(launched[0].p.signals, ['SIGKILL']);
  assert.equal(n.state, 'stopped');
  assert.equal(n.pid, null);
  assert.equal(n.lastExit.signal, 'SIGKILL');
  assert.equal(n.lastExit.by, 'controller');
});

test('a node can be started again after a stop', async () => {
  const { supervisor, launched } = setup();
  await supervisor.start('node-2');
  await supervisor.stop('node-2');
  const n = await supervisor.start('node-2');
  assert.equal(n.state, 'running');
  assert.equal(n.starts, 2);
  assert.equal(launched.length, 2);
});

test('starting a running node or stopping a stopped one is a 409', async () => {
  const { supervisor } = setup();
  await assert.rejects(supervisor.stop('node-1'), (e) => e.status === 409);
  await supervisor.start('node-1');
  await assert.rejects(supervisor.start('node-1'), (e) => e.status === 409);
});

test('an unknown node is a 404', async () => {
  const { supervisor } = setup();
  assert.throws(
    () => supervisor.get('node-9'),
    (e) => e.status === 404
  );
});

test('a node that crashes on start is stopped, with its error in the logs', async () => {
  const { supervisor } = setup({ crash: true, healthy: () => false });
  const n = await supervisor.start('node-1');
  assert.equal(n.state, 'stopped');
  assert.equal(n.lastExit.code, 1);
  assert.equal(n.lastExit.by, 'itself');
  assert.match(supervisor.logs('node-1').join('\n'), /EADDRINUSE/);
});

test('a node that never answers stays "starting"', async () => {
  const { supervisor } = setup({ healthy: () => false });
  const n = await supervisor.start('node-1');
  assert.equal(n.state, 'starting');
});

// ---------- the HTTP API ----------

async function withServer(supervisor, fn) {
  const server = http.createServer(createControllerHandler(supervisor));
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
}

test('HTTP: list, start, stop, logs, errors and CORS', async () => {
  const { supervisor } = setup();
  await withServer(supervisor, async (base) => {
    const get = async (p) => {
      const r = await fetch(base + p);
      return { status: r.status, body: await r.json() };
    };
    const post = async (p) => {
      const r = await fetch(base + p, { method: 'POST' });
      return { status: r.status, body: await r.json() };
    };

    assert.equal((await get('/nodes')).body.length, 2);
    assert.equal((await post('/nodes/node-1/start')).body.state, 'running');
    assert.equal((await post('/nodes/node-1/start')).status, 409);
    assert.equal((await post('/nodes/node-1/stop?signal=SIGHUP')).status, 400);
    const stopped = await post('/nodes/node-1/stop');
    assert.equal(stopped.body.state, 'stopped');
    assert.equal(stopped.body.lastExit.signal, 'SIGKILL');
    assert.deepEqual((await get('/nodes/node-1/logs')).body, { id: 'node-1', lines: [] });
    assert.equal((await get('/nodes/node-7')).status, 404);
    assert.equal((await get('/elsewhere')).status, 404);

    const pre = await fetch(`${base}/nodes/node-1/stop`, { method: 'OPTIONS' });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  });
});

await done();
