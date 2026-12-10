import pg from 'pg';

// PostgreSQL access. A pool keeps a few connections open and reuses them,
// instead of opening a new connection for every request.
//
//   const db = createDb(config.databaseUrl);
//   await db.query('SELECT * FROM nodes WHERE id = $1', ['node-1']);   // -> rows
//
// Values always go in the array, never glued into the SQL text (that prevents SQL injection).
// For a transaction, take one connection with db.pool.connect() so BEGIN..COMMIT stay together.
export function createDb(databaseUrl) {
  const pool = new pg.Pool({ connectionString: databaseUrl });

  // Without this handler, an idle connection dropped by the server would crash the process.
  pool.on('error', (err) => console.error(`postgres: idle connection error (${err.message})`));

  async function query(text, params = []) {
    const result = await pool.query(text, params);
    return result.rows;
  }

  return { pool, query, close: () => pool.end() };
}
