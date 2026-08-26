import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Tests run against a real PostgreSQL database (that is the whole point:
    // the concurrency guarantee lives in the persistence layer). They share one
    // database, so they must not run in parallel with each other.
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 30_000,
    hookTimeout: 60_000,
    globalSetup: ['./test/global-setup.ts'],
    env: {
      NODE_ENV: 'test',
      DATABASE_URL:
        process.env.TEST_DATABASE_URL ??
        'postgres://ontopo:ontopo@localhost:5433/ontopo_test',
    },
  },
});
