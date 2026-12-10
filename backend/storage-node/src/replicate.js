import { Readable } from 'node:stream';
import { verifyTicket, makeReceipt } from '@dfs/common/tickets';
import { getBearerToken } from '@dfs/common/http';
import { createChunkStore, HASH_RE } from './chunkStore.js';

// POST /replicate/:hash
//   Header: Authorization: Bearer <ticket with op 'replicate' for THIS node and THIS chunk>
//   Body:   { sourceUrl: 'http://other-node/chunks/<hash>', sourceTicket: '<get ticket for that node>' }
//
// The Master asks this node to fetch a chunk directly from another node. The bytes travel
// node to node, never through the Master. Only the Master can create a 'replicate' ticket,
// so nobody else can make this node fetch arbitrary URLs.
//
// Pass an existing `store`, or `dataDir` (+ maxChunkBytes, fsync) to create one.
export function createReplicateHandler({
  store,
  dataDir,
  nodeId,
  secret,
  maxChunkBytes = 16 * 1024 * 1024,
  fsync = true,
  fetchTimeoutMs = 30000,
}) {
  const chunks = store ?? createChunkStore({ dataDir, maxChunkBytes, fsync });

  return async function replicate(req, res) {
    const hash = String(req.params.hash || '').toLowerCase();
    if (!HASH_RE.test(hash)) {
      return res.status(400).json({ error: 'hash must be 64 hex characters (SHA-256)' });
    }

    // 1) Is this request really from the Master, for this chunk and this node?
    const check = verifyTicket(getBearerToken(req), secret, { op: 'replicate', hash, node: nodeId });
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

    try {
      // Already here (verified when it was first written): nothing to do.
      if (await chunks.has(hash)) {
        return res
          .status(200)
          .json({ stored: hash, alreadyExisted: true, receipt: makeReceipt(hash, nodeId, secret) });
      }

      // 3) Ask the source node for the chunk
      let source;
      try {
        source = await fetch(url, {
          headers: { Authorization: `Bearer ${sourceTicket}` },
          signal: AbortSignal.timeout(fetchTimeoutMs),
        });
      } catch (err) {
        return res
          .status(502)
          .json({ error: `could not reach the source (${err.cause?.code || err.message})` });
      }
      if (!source.ok) {
        await source.body?.cancel().catch(() => {});
        return res.status(502).json({ error: `source replied HTTP ${source.status}` });
      }

      // 4) Same careful write as an upload: temp file, hash check, fsync, atomic rename
      const { size } = await chunks.write(hash, Readable.fromWeb(source.body));
      return res.status(201).json({ stored: hash, size, receipt: makeReceipt(hash, nodeId, secret) });
    } catch (err) {
      if (res.headersSent) return;
      if (err.code === 'HASH_MISMATCH') {
        return res.status(502).json({ error: 'source sent data that does not match the hash' });
      }
      if (err.code === 'ENOSPC') return res.status(507).json({ error: 'insufficient storage' });
      if (err.code === 'TOO_LARGE') return res.status(502).json({ error: 'source chunk is too large' });
      return res.status(502).json({ error: `copy failed (${err.code || err.message})` });
    }
  };
}
