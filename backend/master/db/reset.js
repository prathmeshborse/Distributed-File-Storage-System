// Recreates every table from schema.sql. ALL file metadata is erased.
// Chunk files already on the nodes' disks are not touched (they just become orphans).
//
//   npm run db:reset
//
// Uses DATABASE_URL, like the Master. No psql needed.
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const url = process.env.DATABASE_URL || 'postgres://postgres:dfs@localhost:5432/dfs';
const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');

const client = new pg.Client({ connectionString: url });
try {
  await client.connect();
  await client.query(schema);
  const { rows } = await client.query('SELECT count(*)::int AS n FROM nodes');
  console.log(`database reset: tables recreated, ${rows[0].n} nodes seeded`);
} catch (err) {
  console.error(`database reset failed: ${err.message}`);
  console.error(`(is PostgreSQL running? try: npm run infra:up)`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
