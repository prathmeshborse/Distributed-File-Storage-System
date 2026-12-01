import assert from 'node:assert/strict';
import { HashRing, hash } from './HashRing.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
	try {
		fn();
		console.log(`  PASS  ${name}`);
		passed++;
	} catch (err) {
		console.log(`  FAIL  ${name}`);
		console.log(`        ${err.message.split('\n')[0]}`);
		failed++;
	}
}

function makeRing(nodeCount, vnodes = 150) {
	const ring = new HashRing(vnodes);
	for (let i = 1; i <= nodeCount; i++) ring.addNode(`node-${i}`);
	return ring;
}

const keys = Array.from({ length: 10000 }, (_, i) => `chunk-${i}`);

console.log('\nHashRing tests\n');

test('addNode creates vnodes and keeps positions sorted', () => {
	const ring = makeRing(3);
	assert.ok(ring.positions.length >= 445 && ring.positions.length <= 450);
	for (let i = 1; i < ring.positions.length; i++) {
		assert.ok(ring.positions[i - 1] < ring.positions[i], 'positions not sorted');
	}
});

test('_findIndex returns first position >= h (binary search)', () => {
	const ring = makeRing(3);
	const p = ring.positions;
	assert.equal(ring._findIndex(p[0]), 0, 'exact match on first position');
	assert.equal(ring._findIndex(p[10]), 10, 'exact match on a middle position');
	assert.equal(ring._findIndex(p[10] + 1), 11, 'just after a position');
	assert.equal(ring._findIndex(p[p.length - 1] + 1), p.length, 'past the end');
	assert.equal(ring._findIndex(-1), 0, 'before the start');
});

test('getNode is deterministic', () => {
	const ring = makeRing(5);
	for (const k of keys.slice(0, 100)) {
		assert.equal(ring.getNode(k), ring.getNode(k));
	}
});

test('getNode on an empty ring returns null', () => {
	assert.equal(new HashRing(150).getNode('anything'), null);
});

test('getNode wraps around past the last position', () => {
	const ring = makeRing(5);
	const last = ring.positions[ring.positions.length - 1];
	let found = null;
	for (let i = 0; i < 200000; i++) {
		if (hash(`wrap-${i}`) > last) {
			found = `wrap-${i}`;
			break;
		}
	}
	assert.ok(found, 'could not find a test key above the last position');
	assert.equal(ring.getNode(found), ring.owners.get(ring.positions[0]));
});

test('getNodes returns r DISTINCT physical nodes', () => {
	const ring = makeRing(5);
	for (const k of keys) {
		const nodes = ring.getNodes(k, 3);
		assert.equal(nodes.length, 3, `expected 3 nodes for ${k}`);
		assert.equal(new Set(nodes).size, 3, `duplicate node for ${k}: ${nodes}`);
	}
});

test('getNodes first element equals getNode', () => {
	const ring = makeRing(5);
	for (const k of keys.slice(0, 500)) {
		assert.equal(ring.getNodes(k, 3)[0], ring.getNode(k));
	}
});

test('getNodes with fewer nodes than r returns every node once', () => {
	const ring = makeRing(3);
	const nodes = ring.getNodes('some-key', 10);
	assert.equal(nodes.length, 3);
	assert.equal(new Set(nodes).size, 3);
});

test('getNodes on an empty ring returns []', () => {
	assert.deepEqual(new HashRing(150).getNodes('k', 3), []);
});

test('removeNode moves ONLY the removed node\'s keys', () => {
	const ring = makeRing(5);
	const before = new Map(keys.map((k) => [k, ring.getNode(k)]));
	ring.removeNode('node-3');
	for (const k of keys) {
		const was = before.get(k);
		const now = ring.getNode(k);
		if (was === 'node-3') {
			assert.notEqual(now, 'node-3', 'key still on removed node');
		} else {
			assert.equal(now, was, `key ${k} moved though its node was not removed`);
		}
	}
});

test('removeNode deletes all vnodes of that node', () => {
	const ring = makeRing(3);
	ring.removeNode('node-2');
	assert.ok(ring.positions.length <= 300 && ring.positions.length >= 295);
	for (const pos of ring.positions) {
		assert.notEqual(ring.owners.get(pos), 'node-2');
	}
	assert.equal(ring.owners.size, ring.positions.length);
});

test('removeNode on an unknown node does nothing', () => {
	const ring = makeRing(3);
	const before = ring.positions.length;
	ring.removeNode('node-99');
	assert.equal(ring.positions.length, before);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);