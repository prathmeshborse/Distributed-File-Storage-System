// The tiny test runner every test file uses. No framework needed:
//
//   import { test, done } from '@dfs/common/testing';
//   test('adds', () => assert.equal(1 + 1, 2));
//   await test('async works', async () => { ... });
//   await done();          // prints "N passed, M failed" and sets the exit code
//
// Tests always run one at a time, in the order they are declared, even when not awaited.
// `npm test` (scripts/test-all.js) runs every *.test.js file and reads that summary line.

let passed = 0;
let failed = 0;
let queue = Promise.resolve();

export function test(name, fn) {
  queue = queue.then(async () => {
    try {
      await fn();
      console.log(`  PASS  ${name}`);
      passed++;
    } catch (err) {
      console.log(`  FAIL  ${name}`);
      console.log(`        ${String(err?.message ?? err).split('\n')[0]}`);
      failed++;
    }
  });
  return queue;
}

export async function done() {
  await queue;
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}
