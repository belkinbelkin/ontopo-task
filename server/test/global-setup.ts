import pg from 'pg';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://ontopo:ontopo@localhost:5433/ontopo_test';

/**
 * Tests run against a real PostgreSQL instance, not a mock and not SQLite.
 * That is not incidental: the double-booking guarantee IS a PostgreSQL
 * exclusion constraint, so a test suite that stubs the database would prove
 * nothing at all.
 *
 * This creates/migrates a dedicated `ontopo_test` database once per run.
 */
export async function setup(): Promise<void> {
  const url = new URL(TEST_DATABASE_URL);
  const dbName = url.pathname.slice(1);

  const adminUrl = new URL(TEST_DATABASE_URL);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });

  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `Cannot reach PostgreSQL at ${adminUrl.host}. Start it first:\n\n    docker compose up -d db\n\n${String(error)}`,
    );
  }

  if (!/^[a-zA-Z0-9_]+$/.test(dbName)) {
    throw new Error(`Refusing to use unsafe test database name: ${dbName}`);
  }
  const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    dbName,
  ]);
  if (rows.length === 0) await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();

  process.env.DATABASE_URL = TEST_DATABASE_URL;
  const { migrate } = await import('../src/db/migrate.js');
  const { closePool } = await import('../src/db/pool.js');
  await migrate(() => {});
  await closePool();
}
