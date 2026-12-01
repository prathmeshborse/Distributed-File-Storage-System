import pg from 'pg';

// A pool keeps several database connections open and reuses them,
// instead of opening a new connection for every request.
const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL || 'postgres://postgres:dfs@localhost:5432/dfs',
});

// Run one SQL statement. Values go in the array, never glued into the SQL text
// (that prevents SQL injection).
//   query('SELECT * FROM nodes WHERE id = $1', ['node-1'])
export async function query(text, params = []) {
  const result = await pool.query(text, params);
  return result.rows;
}

export default pool;