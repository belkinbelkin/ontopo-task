import { buildApp } from './app.js';
import { config } from './config.js';
import { closePool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { seed } from './db/seed.js';

async function main(): Promise<void> {
  // Convenience for `docker compose up`: the API brings the schema and demo
  // data with it so the whole demo is genuinely one command. A real deployment
  // runs migrations as a separate, gated step — see README.
  if (process.env.AUTO_MIGRATE === 'true') await migrate();
  if (process.env.AUTO_SEED === 'true') await seed({ onlyIfEmpty: true });

  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    // Stop accepting, let in-flight booking transactions finish, then release
    // the pool. A booking killed mid-transaction rolls back cleanly, so the
    // worst case is a diner retry with the same idempotency key.
    await app.close();
    await closePool();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
