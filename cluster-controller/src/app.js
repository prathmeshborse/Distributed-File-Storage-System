import { cors } from '@dfs/common/http';

// The controller's HTTP API (plain node:http, no framework):
//
//   GET  /health
//   GET  /nodes                 every node's process state
//   GET  /nodes/:id             one node
//   GET  /nodes/:id/logs        the node's last output lines
//   POST /nodes/:id/stop        kill the process (SIGKILL: a real crash). ?signal=SIGTERM for a clean stop
//   POST /nodes/:id/start       start it again, with the same data folder, and wait until it answers
export function createControllerHandler(supervisor, { corsOrigin = '*' } = {}) {
  const allowCors = cors({ origin: corsOrigin });

  const send = (res, status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  };

  return async function handler(req, res) {
    if (allowCors(req, res)) return; // preflight answered

    const url = new URL(req.url, 'http://controller');
    const parts = url.pathname.split('/').filter(Boolean); // ['nodes', 'node-1', 'stop']

    try {
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });

      if (parts[0] !== 'nodes' || parts.length > 3) return send(res, 404, { error: 'no such endpoint' });

      if (parts.length === 1 && req.method === 'GET') return send(res, 200, supervisor.list());

      const id = parts[1];
      const action = parts[2];

      if (!action && req.method === 'GET') return send(res, 200, supervisor.get(id));
      if (action === 'logs' && req.method === 'GET') {
        return send(res, 200, { id, lines: supervisor.logs(id) });
      }
      if (action === 'stop' && req.method === 'POST') {
        const signal = url.searchParams.get('signal') || 'SIGKILL';
        if (!['SIGKILL', 'SIGTERM'].includes(signal)) {
          return send(res, 400, { error: 'signal must be SIGKILL or SIGTERM' });
        }
        return send(res, 200, await supervisor.stop(id, signal, 'controller'));
      }
      if (action === 'start' && req.method === 'POST') {
        return send(res, 200, await supervisor.start(id));
      }
      return send(res, 404, { error: 'no such endpoint' });
    } catch (err) {
      return send(res, err.status || 500, { error: err.message });
    }
  };
}
