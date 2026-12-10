// Small HTTP helpers shared by the Master, the storage nodes and the cluster controller.

// "Authorization: Bearer <token>" -> "<token>", or undefined.
export function getBearerToken(req) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  return scheme === 'Bearer' ? token : undefined;
}

// Allow a browser page on another port (the future web UI) to call this server.
//
// Works as Express middleware and with a plain node:http server:
//   app.use(cors());                               Express
//   if (cors()(req, res)) return;                  node:http (true = preflight answered)
//
// No cookies or logins are involved, so allowing any origin is safe for this local project.
// Uploads send an Authorization header, which makes the browser send a preflight OPTIONS
// request first. That request is answered here with 204 and never reaches the routes.
export function cors({ origin = process.env.CORS_ORIGIN || '*' } = {}) {
  return function corsMiddleware(req, res, next) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
    if (origin !== '*') res.setHeader('Vary', 'Origin');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return true;
    }
    if (next) next();
    return false;
  };
}
