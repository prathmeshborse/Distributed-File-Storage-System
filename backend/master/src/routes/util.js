export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Wrap an async route so an unexpected error becomes a 500 with a short message,
// instead of an unhandled rejection.
export function handle(label, fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      console.error(`${label} failed:`, err.message);
      if (!res.headersSent) res.status(500).json({ error: `${label} failed` });
    }
  };
}
