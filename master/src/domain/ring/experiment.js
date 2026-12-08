// Experiment: how evenly does the ring spread keys, and how many keys move when a node is removed?
// Run from the project root:  node master/src/domain/ring/experiment.js
import { HashRing, hash } from './HashRing.js';

const NODE_COUNT = 10;
const KEY_COUNT = 100000;
const REMOVED = 'node-3';

const keys = Array.from({ length: KEY_COUNT }, (_, i) => `chunk-${i}`);

function countPerNode(ring) {
  const counts = new Map();
  for (let i = 1; i <= NODE_COUNT; i++) counts.set(`node-${i}`, 0);
  for (const k of keys) {
    const owner = ring.getNode(k);
    counts.set(owner, counts.get(owner) + 1);
  }
  return [...counts.values()];
}

function pct(x) {
  return (x * 100).toFixed(1) + '%';
}

console.log(
  `\n${NODE_COUNT} nodes, ${KEY_COUNT} keys. Perfect split = ${KEY_COUNT / NODE_COUNT} keys per node.\n`
);

const rows = [];

for (const vnodes of [1, 10, 150]) {
  const ring = new HashRing(vnodes);
  for (let i = 1; i <= NODE_COUNT; i++) ring.addNode(`node-${i}`);

  const counts = countPerNode(ring);
  const max = Math.max(...counts);
  const min = Math.min(...counts);
  const mean = KEY_COUNT / NODE_COUNT;

  // keys moved when one node is removed
  const before = keys.map((k) => ring.getNode(k));
  ring.removeNode(REMOVED);
  let moved = 0;
  keys.forEach((k, i) => {
    if (ring.getNode(k) !== before[i]) moved++;
  });

  rows.push({
    vnodes,
    min,
    max,
    'max/min': min === 0 ? 'infinite (a node got 0 keys)' : (max / min).toFixed(2),
    'busiest vs fair share': pct((max - mean) / mean) + ' over',
    'keys moved on removal': pct(moved / KEY_COUNT),
  });
}

console.table(rows);

// Comparison: plain modulo hashing, going from 10 nodes to 9
let movedModulo = 0;
for (const k of keys) {
  if (hash(k) % NODE_COUNT !== hash(k) % (NODE_COUNT - 1)) movedModulo++;
}
console.log(
  `hash % N, going from ${NODE_COUNT} to ${NODE_COUNT - 1} nodes: ${pct(movedModulo / KEY_COUNT)} of keys move\n`
);
