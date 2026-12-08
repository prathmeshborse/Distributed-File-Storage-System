// End-to-end: crash a storage node in the middle of an upload, restart it, check everything.
//
//   npm run e2e:stop-start
//   npm run e2e:stop-start -- --size 60 --delay-ms 1500 --streams 2 --json
//
// Needs: PostgreSQL + Redis (npm run infra:up), the Master (npm run master) and the
// cluster controller (npm run nodes). The steps and checks are in
// packages/client-core/src/scenario.js; the UI's scenario button will run the same code.
import { runStopStartScenario } from '@dfs/client-core';
import { MASTER_PORT, CONTROLLER_PORT } from '@dfs/common/cluster';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : Number(argv[i + 1]);
};
const asJson = argv.includes('--json');

const masterUrl = process.env.MASTER_URL || `http://localhost:${MASTER_PORT}`;
const controllerUrl = process.env.CONTROLLER_URL || `http://localhost:${CONTROLLER_PORT}`;

try {
  const result = await runStopStartScenario({
    masterUrl,
    controllerUrl,
    sizeMiB: opt('--size', 60),
    streams: opt('--streams', 2),
    chunkDelayMs: opt('--delay-ms', 1500),
    onStep: (line) => {
      if (!asJson) console.log(line);
    },
  });

  if (asJson) {
    console.log(JSON.stringify(result));
  } else {
    console.log('\n--- checks ---');
    for (const c of result.checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}  (${c.detail})`);
    console.log(
      `\n${result.pass ? 'PASSED' : 'FAILED'}: ${result.checks.filter((c) => c.pass).length}/${result.checks.length} checks`
    );
  }
  process.exitCode = result.pass ? 0 : 1;
} catch (err) {
  console.error(`scenario could not run: ${err.message}`);
  process.exitCode = 1;
}
