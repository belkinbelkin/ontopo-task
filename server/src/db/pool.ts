import pg from 'pg';
import { config } from '../config.js';

const { Pool, types } = pg;

// node-postgres hands back `numeric` as a string and int8 as a string. Every
// int8 we read is an id or a small count, so parsing to number is safe here and
// keeps the domain code free of string-id noise.
types.setTypeParser(types.builtins.INT8, (value: string) => Number(value));

export type Db = pg.Pool | pg.PoolClient;

export const pool = new Pool({
  connectionString: config.databaseUrl,
  // The concurrency test fires dozens of parallel bookings at one process; the
  // pool has to be wide enough that they genuinely race in the database rather
  // than queueing politely in Node.
  max: Number(process.env.PG_POOL_MAX ?? 30),
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
  // An idle client blew up (e.g. the primary failed over). Log and let the pool
  // replace it — never crash the API for this.
  console.error('[pg] idle client error', err);
});

/**
 * Run `fn` inside a transaction, rolling back on any throw.
 *
 * Everything that mutates seating state goes through here: allocation and the
 * occupation rows that prove it must commit together or not at all.
 */
export async function withTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
  options: { isolationLevel?: 'read committed' | 'repeatable read' } = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(
      options.isolationLevel
        ? `BEGIN ISOLATION LEVEL ${options.isolationLevel.toUpperCase()}`
        : 'BEGIN',
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Connection is already gone; the server rolls back for us.
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  await pool.end();
}
