import { createHash } from 'node:crypto';

// Turn any string into a number between 0 and 4,294,967,295 (a position on the ring).
// SHA-256 gives 32 bytes. We keep only the first 4 bytes as an unsigned 32-bit number.
export function hash(str) {
    return createHash('sha256').update(str).digest().readUInt32BE(0);
}

export class HashRing {
    constructor(vnodes = 150) {
        this.vnodes = vnodes;       // virtual nodes per physical node
        this.positions = [];        // sorted array of ring positions (numbers)
        this.owners = new Map();    // position -> physical node id
        this.nodes = new Set();     // physical node ids currently in the ring
    }

    // DONE FOR YOU. Adds `vnodes` points for this node, labeled "node-1#0", "node-1#1", ...
    // Decision: if two vnodes ever hash to the same position, the later one is skipped.
    addNode(id) {
        if (this.nodes.has(id)) return;
        this.nodes.add(id);
        for (let i = 0; i < this.vnodes; i++) {
            const pos = hash(`${id}#${i}`);
            if (this.owners.has(pos)) continue;
            this.owners.set(pos, id);
            this.positions.push(pos);
        }
        this.positions.sort((a, b) => a - b); // the comparator matters: default sort is alphabetical!
    }

    // TODO 1: BINARY SEARCH.
    // Return the index of the first position that is >= h.
    // If every position is smaller than h, return this.positions.length.
    //
    // Plan:
    //   let lo = 0, hi = this.positions.length
    //   while (lo < hi):
    //       mid = Math.floor((lo + hi) / 2)
    //       if this.positions[mid] < h  -> the answer is to the right: lo = mid + 1
    //       else                         -> the answer is mid or to the left: hi = mid
    //   return lo
    //
    // Write the loop yourself. Do NOT use find() or findIndex(): they are O(n).
    _findIndex(h) {
        let low = 0, high = this.positions.length;
        let mid = 0;

        while(low < high){
            mid = low + Math.floor((high - low) / 2);
            if(this.positions[mid] < h){
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        return low;
    }

    // DONE FOR YOU (once TODO 1 works). Which node owns this key?
    getNode(key) {
        if (this.positions.length === 0) return null;
        let i = this._findIndex(hash(key));
        if (i === this.positions.length) i = 0; // ran past the end: wrap around the circle
        return this.owners.get(this.positions[i]);
    }

    // TODO 2: DISTINCT REPLICAS.
    // Return an array of up to r DIFFERENT physical node ids for this key.
    //
    // Plan:
    //   - empty ring -> return []
    //   - start at the same index getNode() would use (wrap to 0 if past the end)
    //   - walk clockwise one position at a time, wrapping around with the % operator
    //   - for each position, look up its owner; if you have not picked that node yet, pick it
    //   - stop when you have r nodes OR you have walked the whole ring once
    //     (if there are fewer than r physical nodes, return as many as exist)
    //
    // Hint: a Set (or checking result.includes(...)) tells you "already picked this node".
    getNodes(key, r) {
        if(this.positions.length == 0)
            return [];
        
        let size = this.positions.length;
        let ind = this._findIndex(hash(key));
        let result = [];
        let count = 0;
        while(result.length < r && result.length < this.nodes.size && count < size){
            count++;
            let position = this.positions[ind % size];
            let owner = this.owners.get(position);
            if(!result.includes(owner)){
                result.push(owner);
            }
            ind++;
        }
        
        return result;
    }

    // TODO 3: REMOVE A NODE.
    // Delete the node and ALL of its vnodes from the ring.
    //
    // Plan:
    //   - if the node is not in this.nodes, do nothing
    //   - remove it from this.nodes
    //   - remove every position owned by this node from this.owners
    //   - rebuild this.positions without those positions
    //     (hint: this.positions.filter(...) checking this.owners.get(pos) !== id,
    //      so do the filter BEFORE you delete from this.owners, or collect the positions first)
    removeNode(id) {
        if (!this.nodes.has(id)) return;
        
        // Delete the node from the set of nodes
        this.nodes.delete(id);

        // Delete the positions from owners
        let vnodeCount = 0;
        for (let i = 0; i< this.positions.length; i++) {
            let pos = this.positions[i];
            if (this.owners.get(pos) === id) {
                vnodeCount++;
                this.owners.delete(pos);
            }
        }

        // then rebuild positions without the deleted ones
        this.positions = this.positions.filter(pos => this.owners.has(pos));
        // console.log(`Removed node ${id} and its ${vnodeCount} vnodes. Remaining nodes: ${[...this.nodes].join(', ')}`);
    }
}