import { Router } from 'express';
import { verifyHeartbeat } from '@dfs/common/tickets';
import { getBearerToken } from '@dfs/common/http';

const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

// POST /internal/heartbeat
// A storage node says "I am alive", signed with the shared secret.
// The Master only stores it in Redis, where it expires on its own. No database write.
export function createHeartbeatRouter({ config, heartbeats }) {
  const router = Router();

  router.post('/internal/heartbeat', async (req, res) => {
    const nodeId = req.body?.nodeId;
    if (typeof nodeId !== 'string' || !NODE_ID_RE.test(nodeId)) {
      return res.status(400).json({ error: 'nodeId is required' });
    }

    const check = verifyHeartbeat(getBearerToken(req), config.ticketSecret, nodeId);
    if (!check.ok) {
      return res.status(401).json({ error: `heartbeat rejected: ${check.reason}` });
    }

    const freeBytes = Number.isFinite(req.body.freeBytes) ? req.body.freeBytes : null;
    try {
      await heartbeats.record(nodeId, { at: Date.now(), freeBytes });
      return res.status(204).end();
    } catch {
      // Redis is unreachable. Tell the node; it simply tries again next interval.
      return res.status(503).json({ error: 'heartbeat store unavailable' });
    }
  });

  return router;
}
