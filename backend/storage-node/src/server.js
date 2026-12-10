import express from 'express';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { statfs } from 'node:fs/promises';
import { verifyTicket, makeReceipt } from '@dfs/common/tickets';
import { cors, getBearerToken } from '@dfs/common/http';
import { config } from './config.js';
import { createChunkStore, HASH_RE } from './chunkStore.js';
import { createReplicateHandler } from './replicate.js';
import { startHeartbeat } from './heartbeat.js';

// A storage node is a simple chunk store: save a chunk, return a chunk, copy a chunk from
// another node when the Master says so, and send heartbeats. It knows nothing about files.

const { nodeId, ticketSecret: secret } = config;
const store = createChunkStore({
  dataDir: config.dataDir,
  maxChunkBytes: config.maxChunkBytes,
  fsync: config.fsync,
});
const receipt = (hash) => makeReceipt(hash, nodeId, secret);

const app = express();
app.use(cors({ origin: config.corsOrigin }));

// No express.json() or express.raw() here on purpose: they would load the whole request body
// into memory. Chunk routes stream `req` straight to disk instead (see docs/learning-notes.md).

app.get('/health', (_req, res) => res.json({ ok: true, nodeId }));

// What this node actually has on disk (the Master's database is a separate view of the same thing).
app.get('/stats', async (_req, res) => {
  try {
    const { chunks, bytes } = await store.usage();
    const fs = await statfs(config.dataDir);
    res.json({ nodeId, chunks, bytes, freeBytes: Number(fs.bavail) * Number(fs.bsize) });
  } catch (err) {
    console.error('stats failed:', err.message);
    res.status(500).json({ error: 'could not read stats' });
  }
});

// POST /chunks/:hash  Store a chunk. The :hash is the client's CLAIM; the bytes must match it.
app.post('/chunks/:hash', async (req, res) => {
  const hash = req.params.hash.toLowerCase();
  if (!HASH_RE.test(hash)) {
    return res.status(400).json({ error: 'hash must be 64 hex characters (SHA-256)' });
  }

  const check = verifyTicket(getBearerToken(req), secret, { op: 'put', hash, node: nodeId });
  if (!check.ok) {
    res.set('Connection', 'close'); // do not wait for the unread upload body
    return res.status(401).json({ error: `ticket rejected: ${check.reason}` });
  }

  try {
    // Idempotent: a chunk that is already stored is not written again.
    if (await store.has(hash)) {
      req.resume(); // drain the body so the connection finishes cleanly
      return res.status(200).json({ stored: hash, alreadyExisted: true, receipt: receipt(hash) });
    }

    const { size } = await store.write(hash, req);
    return res.status(201).json({ stored: hash, size, receipt: receipt(hash) });
  } catch (err) {
    if (res.headersSent || res.destroyed) return;
    if (err.code === 'HASH_MISMATCH') {
      return res.status(400).json({ error: 'hash mismatch', expected: hash, actual: err.actual });
    }
    if (err.code === 'TOO_LARGE') {
      return res.status(413).json({ error: `chunk exceeds ${config.maxChunkBytes} bytes` });
    }
    if (err.code === 'ENOSPC') return res.status(507).json({ error: 'insufficient storage' });
    if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') return; // the client cancelled mid-upload

    console.error('write failed:', err);
    return res.status(500).json({ error: 'write failed' });
  }
});

// GET /chunks/:hash  Stream a stored chunk back.
app.get('/chunks/:hash', async (req, res) => {
  const hash = req.params.hash.toLowerCase();
  if (!HASH_RE.test(hash)) {
    return res.status(400).json({ error: 'hash must be 64 hex characters (SHA-256)' });
  }

  const check = verifyTicket(getBearerToken(req), secret, { op: 'get', hash, node: nodeId });
  if (!check.ok) {
    return res.status(401).json({ error: `ticket rejected: ${check.reason}` });
  }

  let size;
  try {
    size = await store.sizeOf(hash);
  } catch (err) {
    console.error('stat failed:', err);
    return res.status(500).json({ error: 'read failed' });
  }
  if (size === null) return res.status(404).json({ error: 'chunk not found' });

  res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': size });
  try {
    await pipeline(store.readStream(hash), res);
  } catch {
    // the client disconnected during the download; nothing to clean up
  }
});

// POST /replicate/:hash  The Master asks this node to copy a chunk from another node.
app.post(
  '/replicate/:hash',
  express.json({ limit: '10kb' }),
  createReplicateHandler({ store, nodeId, secret })
);

// Leftovers in tmp/ can only come from a crash during an earlier upload.
await store.resetTmp();

app.listen(config.port, () => {
  console.log(
    `${nodeId} listening on :${config.port}, data in ${path.resolve(config.dataDir)}, fsync=${config.fsync}`
  );
  startHeartbeat({
    nodeId,
    secret,
    masterUrl: config.masterUrl,
    intervalMs: config.heartbeatIntervalMs,
    dataDir: config.dataDir,
  });
});
