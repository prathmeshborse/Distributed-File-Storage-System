import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, open, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { verifyTicket, signTicket } from './ticket.js';

const HASH_RE = /^[a-f0-9]{64}$/;

// Same idea as in server.js: pass the bytes through while hashing and counting them.
class HashingTransform extends Transform {
  constructor(maxBytes) {
    super();
    this.hash = createHash('sha256');
    this.bytes = 0;
    this.maxBytes = maxBytes;
  }

  _transform(chunk, _encoding, cb) {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) {
      const err = new Error('chunk too large');
      err.code = 'TOO_LARGE';
      return cb(err);
    }
    this.hash.update(chunk);
    cb(null, chunk);
  }

  digest() {
    return this.hash.digest('hex');
  }
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

// POST /replicate/:hash
//   Header: Authorization: Bearer <ticket with op 'replicate' for THIS node and THIS chunk>
//   Body:   { sourceUrl: 'http://other-node/chunks/<hash>', sourceTicket: '<get ticket for that node>' }
//
// The Master asks this node to fetch a chunk directly from another node. The bytes travel
// node to node, never through the Master. Only the Master can create a 'replicate' ticket,
// so nobody else can make this node fetch arbitrary URLs.
export function createReplicateHandler({
  dataDir,
  nodeId,
  secret,
  maxChunkBytes = 16 * 1024 * 1024,
  fsync = true,
  fetchTimeoutMs = 30000,
}) {
  const tmpDir = path.join(dataDir, 'tmp');
  const chunkPath = (hash) => path.join(dataDir, hash.slice(0, 2), hash.slice(2, 4), hash);
  const makeReceipt = (hash) => signTicket({ op: 'stored', hash, node: nodeId }, secret, 3600);

  return async function replicate(req, res) {
    const hash = String(req.params.hash || '').toLowerCase();
    if (!HASH_RE.test(hash)) {
      return res.status(400).json({ error: 'hash must be 64 hex characters (SHA-256)' });
    }

    // 1) Is this request really from the Master, for this chunk and this node?
    const [scheme, token] = (req.headers.authorization || '').split(' ');
    const check = verifyTicket(scheme === 'Bearer' ? token : undefined, secret, {
      op: 'replicate',
      hash,
      node: nodeId,
    });
    if (!check.ok) {
      return res.status(401).json({ error: `ticket rejected: ${check.reason}` });
    }

    // 2) Validate the instructions
    const { sourceUrl, sourceTicket } = req.body || {};
    let url;
    try {
      url = new URL(sourceUrl);
    } catch {
      return res.status(400).json({ error: 'sourceUrl must be a valid URL' });
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      return res.status(400).json({ error: 'sourceUrl must use http or https' });
    }
    if (typeof sourceTicket !== 'string' || sourceTicket.length === 0 || sourceTicket.length > 2048) {
      return res.status(400).json({ error: 'sourceTicket is required' });
    }

    const finalPath = chunkPath(hash);
    const tmpPath = path.join(tmpDir, `${hash}.${randomUUID()}.tmp`);

    try {
      // Already here (verified when it was first written): nothing to do.
      if (await exists(finalPath)) {
        return res.status(200).json({ stored: hash, alreadyExisted: true, receipt: makeReceipt(hash) });
      }

      // 3) Ask the source node for the chunk
      let source;
      try {
        source = await fetch(url, {
          headers: { Authorization: `Bearer ${sourceTicket}` },
          signal: AbortSignal.timeout(fetchTimeoutMs),
        });
      } catch (err) {
        return res.status(502).json({ error: `could not reach the source (${err.cause?.code || err.message})` });
      }
      if (!source.ok) {
        await source.body?.cancel().catch(() => {});
        return res.status(502).json({ error: `source replied HTTP ${source.status}` });
      }

      // 4) Same careful write as an upload: temp file, hash check, fsync, atomic rename
      await mkdir(tmpDir, { recursive: true });
      const hasher = new HashingTransform(maxChunkBytes);
      await pipeline(Readable.fromWeb(source.body), hasher, createWriteStream(tmpPath));

      if (hasher.digest() !== hash) {
        await rm(tmpPath, { force: true });
        return res.status(502).json({ error: 'source sent data that does not match the hash' });
      }

      if (fsync) {
        const fh = await open(tmpPath, 'r+');
        try {
          await fh.sync();
        } finally {
          await fh.close();
        }
      }

      await mkdir(path.dirname(finalPath), { recursive: true });
      await rename(tmpPath, finalPath);

      return res.status(201).json({ stored: hash, size: hasher.bytes, receipt: makeReceipt(hash) });
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      if (res.headersSent) return;
      if (err.code === 'ENOSPC') return res.status(507).json({ error: 'insufficient storage' });
      if (err.code === 'TOO_LARGE') return res.status(502).json({ error: 'source chunk is too large' });
      return res.status(502).json({ error: `copy failed (${err.code || err.message})` });
    }
  };
}