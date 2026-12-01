import { Router } from 'express';
import { verifyHeartbeat } from './heartbeat.js';
import { recordHeartbeat } from './redis.js';

const TICKET_SECRET = process.env.TICKET_SECRET || 'dev-secret';
const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const router = Router();

function getBearerToken(req) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  return scheme === 'Bearer' ? token : undefined;
}

// A storage node says "I am alive", signed with the shared secret.
// The Master only stores it in Redis, where it expires on its own. No database write.
router.post('/internal/heartbeat', async (req, res) => {
  const nodeId = req.body?.nodeId;
  if (typeof nodeId !== 'string' || !NODE_ID_RE.test(nodeId)) {
    return res.status(400).json({ error: 'nodeId is required' });
  }

  const check = verifyHeartbeat(getBearerToken(req), TICKET_SECRET, nodeId);
  if (!check.ok) {
    return res.status(401).json({ error: `heartbeat rejected: ${check.reason}` });
  }

  const freeBytes = Number.isFinite(req.body.freeBytes) ? req.body.freeBytes : null;

  try {
    await recordHeartbeat(nodeId, { at: Date.now(), freeBytes });
    return res.status(204).end();
  } catch (err) {
    // Redis is unreachable. Tell the node; it will simply try again next interval.
    return res.status(503).json({ error: 'heartbeat store unavailable' });
  }
});

export default router;