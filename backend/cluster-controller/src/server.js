import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODES, CONTROLLER_PORT, MASTER_PORT } from '@dfs/common/cluster';
import { createSupervisor } from './supervisor.js';
import { createControllerHandler } from './app.js';

// DEV ONLY. Runs the five storage nodes as child processes and lets you stop and start them
// over HTTP, so a script (or later the UI) can crash a node mid-upload and bring it back.
//
//   npm run nodes                    starts the controller and all five nodes
//   NO_AUTOSTART=1 npm run nodes     starts the controller only
//
// Each node keeps its chunks in backend/storage-node/data/node-N, so a restarted node still has its data.
// Ctrl+C stops the controller and every node.

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '../../storage-node');
const nodeEntry = path.join(nodeDir, 'src/server.js');
const port = Number(process.env.CONTROLLER_PORT || CONTROLLER_PORT);
const masterUrl = process.env.MASTER_URL || `http://127.0.0.1:${MASTER_PORT}`;

function launch(node) {
  const dataDir = path.join(nodeDir, 'data', node.id);
  mkdirSync(dataDir, { recursive: true });
  return spawn(process.execPath, [nodeEntry], {
    cwd: nodeDir,
    env: {
      ...process.env,
      PORT: String(node.port),
      NODE_ID: node.id,
      DATA_DIR: dataDir,
      MASTER_URL: masterUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function checkHealth(node) {
  const res = await fetch(`${node.address}/health`, { signal: AbortSignal.timeout(500) });
  const body = await res.json().catch(() => ({}));
  return res.ok && body.nodeId === node.id; // make sure it is OUR node on that port
}

const supervisor = createSupervisor({ nodes: NODES, launch, checkHealth });
const server = http.createServer(
  createControllerHandler(supervisor, { corsOrigin: process.env.CORS_ORIGIN || '*' })
);

server.on('error', (err) => {
  console.error(`controller: ${err.message}`);
  process.exit(1);
});

server.listen(port, async () => {
  console.log(`cluster controller listening on :${port}`);
  if (!process.env.NO_AUTOSTART) {
    await supervisor.startAll();
    const states = supervisor.list().map((n) => `${n.id}=${n.state}`);
    console.log(`controller: ${states.join(' ')}`);
  }
});

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('controller: stopping all nodes');
    server.close();
    await supervisor.stopAll('SIGTERM');
    process.exit(0);
  });
}
