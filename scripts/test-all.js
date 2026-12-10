// Runs every *.test.js file in the project and prints one line per file.
// Exit code is 0 only if every file passes.
//
//   npm test
//
// None of these tests need PostgreSQL, Redis or running servers.
// The end-to-end checks that do need them live in scripts/e2e/.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEARCH = ['packages', 'master', 'storage-node', 'cluster-controller', 'cli', 'web', 'tests'];

function findTests(dir) {
  let found = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === 'data') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) found = found.concat(findTests(full));
    else if (e.name.endsWith('.test.js')) found.push(full);
  }
  return found;
}

const files = SEARCH.flatMap((d) => findTests(path.join(root, d))).sort();
let failed = 0;
let totalPassed = 0;

for (const file of files) {
  const rel = path.relative(root, file);
  const run = spawnSync(process.execPath, [file], { cwd: root, encoding: 'utf8' });
  const output = `${run.stdout}${run.stderr}`;
  const summary = output.match(/(\d+) passed, (\d+) failed/g)?.pop() ?? '';
  totalPassed += Number(summary.split(' ')[0]) || 0;

  if (run.status === 0) {
    console.log(`PASS  ${rel.padEnd(48)} ${summary}`);
  } else {
    failed++;
    console.log(`FAIL  ${rel.padEnd(48)} ${summary || 'did not run (see below)'}`);
    const lines = output.split('\n').filter((l) => /FAIL|Error|Cannot find/.test(l));
    for (const l of lines.slice(0, 6)) console.log(`        ${l.trim()}`);
  }
}

console.log();
if (failed === 0) {
  console.log(`All ${files.length} test files passed (${totalPassed} tests).`);
} else {
  console.log(`${failed} of ${files.length} test files failed.`);
  process.exit(1);
}
