import { createHash } from 'node:crypto';

// Consistent hashing ring. Each physical node owns `vnodes` points on a circle of 2^32
// positions; a key belongs to the first point clockwise from its own position.
// How it works and why vnodes matter: docs/learning-notes.md, section "Hash ring".

// Turn any string into a position on the ring (0 .. 4,294,967,295):
// the first 4 bytes of its SHA-256, read as an unsigned 32-bit number.
export function hash(str) {
  return createHash('sha256').update(str).digest().readUInt32BE(0);
}

export class HashRing {
  constructor(vnodes = 150) {
    this.vnodes = vnodes; // virtual nodes per physical node
    this.positions = []; // sorted ring positions
    this.owners = new Map(); // position -> physical node id
    this.nodes = new Set(); // physical node ids in the ring
  }

  // Adds `vnodes` points labeled "node-1#0", "node-1#1", ...
  // If two vnodes ever hash to the same position, the later one is skipped.
  addNode(id) {
    if (this.nodes.has(id)) return;
    this.nodes.add(id);
    for (let i = 0; i < this.vnodes; i++) {
      const pos = hash(`${id}#${i}`);
      if (this.owners.has(pos)) continue;
      this.owners.set(pos, id);
      this.positions.push(pos);
    }
    this.positions.sort((a, b) => a - b); // numeric comparator: the default sort is alphabetical
  }

  // Binary search: index of the first position >= h, or positions.length if there is none.
  _findIndex(h) {
    let low = 0;
    let high = this.positions.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (this.positions[mid] < h) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low;
  }

  // The single node that owns this key.
  getNode(key) {
    if (this.positions.length === 0) return null;
    let i = this._findIndex(hash(key));
    if (i === this.positions.length) i = 0; // ran past the end: wrap around the circle
    return this.owners.get(this.positions[i]);
  }

  // Up to r DIFFERENT physical nodes for this key, walking clockwise from its position.
  // Returns fewer than r when the ring has fewer than r physical nodes.
  getNodes(key, r) {
    if (this.positions.length === 0) return [];

    const size = this.positions.length;
    let ind = this._findIndex(hash(key));
    const result = [];
    let count = 0;
    while (result.length < r && result.length < this.nodes.size && count < size) {
      count++;
      const owner = this.owners.get(this.positions[ind % size]);
      if (!result.includes(owner)) result.push(owner);
      ind++;
    }
    return result;
  }

  // Remove a node and all of its vnodes.
  removeNode(id) {
    if (!this.nodes.has(id)) return;
    this.nodes.delete(id);
    for (const pos of this.positions) {
      if (this.owners.get(pos) === id) this.owners.delete(pos);
    }
    this.positions = this.positions.filter((pos) => this.owners.has(pos));
  }
}
