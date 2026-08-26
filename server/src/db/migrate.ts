import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, closePool } from './pool.js';
import { isMain } from '../lib/is-main.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

/**
 * Deliberately tiny migration runner: files applied once, in filename order,
 * each inside its own transaction, tracked in `schema_migrations`.
 * A real deployment would use a migration tool with down-migrations and
 * advisory-locked concurrent-deploy safety — noted in the README.
 */
export async function migrate(log: (msg: string) => void = console.log): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  // Two API containers booting at once must not both run 001. The advisory lock
  // serialises them; the second one finds every migration already applied.
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [727_001]);

    const { rows } = await client.query<{ name: string }>(
      'SELECT name FROM schema_migrations',
    );
    const applied = new Set(rows.map((row) => row.name));

    const files = (await readdir(migrationsDir))
      .filter((name) => name.endsWith('.sql'))
      .sort();

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(join(migrationsDir, file), 'utf8');
      log(`[migrate] applying ${file}`);
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    log('[migrate] up to date');
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [727_001]).catch(() => {});
    client.release();
  }
}

if (isMain(import.meta.url)) {
  migrate()
    .then(() => closePool())
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
