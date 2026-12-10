import { HashRing } from './ring/HashRing.js';

const HASH_RE = /^[a-f0-9]{64}$/;
export const MAX_CHUNKS = 2000; // 2000 x 5MB = about 10GB per file
export const MAX_CHUNK_SIZE = 8 * 1024 * 1024; // the client sends 5MB chunks; 8MB is a safe ceiling

// Build a ring from the node rows that came out of the database.
export function buildRing(nodeRows, vnodes = 150) {
  const ring = new HashRing(vnodes);
  for (const n of nodeRows) ring.addNode(n.id);
  return ring;
}

// Check what the client sent. Never trust input from outside.
// Returns { ok: true, value: { filename, chunks, totalSize } } or { ok: false, error }.
export function validateUploadBody(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'body must be a JSON object' };
  }

  const { filename, chunks } = body;

  if (typeof filename !== 'string' || filename.trim() === '' || filename.length > 255) {
    return { ok: false, error: 'filename must be a non-empty string (max 255 characters)' };
  }
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return { ok: false, error: 'chunks must be a non-empty array' };
  }
  if (chunks.length > MAX_CHUNKS) {
    return { ok: false, error: `too many chunks (max ${MAX_CHUNKS})` };
  }

  let totalSize = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (!c || typeof c !== 'object') {
      return { ok: false, error: `chunk ${i} must be an object` };
    }
    if (c.index !== i) {
      return { ok: false, error: `chunk indexes must be 0,1,2,... in order (problem at position ${i})` };
    }
    if (typeof c.hash !== 'string' || !HASH_RE.test(c.hash)) {
      return { ok: false, error: `chunk ${i}: hash must be 64 lowercase hex characters` };
    }
    if (!Number.isInteger(c.size) || c.size <= 0 || c.size > MAX_CHUNK_SIZE) {
      return { ok: false, error: `chunk ${i}: size must be a whole number between 1 and ${MAX_CHUNK_SIZE}` };
    }
    totalSize += c.size;
  }

  return {
    ok: true,
    value: {
      filename: filename.trim(),
      chunks: chunks.map((c) => ({ index: c.index, hash: c.hash, size: c.size })),
      totalSize,
    },
  };
}

// Ask the ring where each chunk should go.
// Decision: the ring key is the chunk HASH, so identical chunks always get the same nodes.
// Returns { ok: true, chunks: [{ index, hash, size, nodes: [...] }] } or { ok: false, error }.
export function planUpload(ring, chunks, replicas) {
  if (!Number.isInteger(replicas) || replicas < 1) {
    return {
      ok: false,
      error: 'replicas must be a positive integer',
    };
  }
  const planned = [];
  for (const c of chunks) {
    const nodes = ring.getNodes(c.hash, replicas);
    if (nodes.length < replicas) {
      return {
        ok: false,
        error: `only ${nodes.length} alive node(s) available, but ${replicas} replicas are required`,
      };
    }
    planned.push({ ...c, nodes });
  }
  return { ok: true, chunks: planned };
}
