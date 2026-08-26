export interface AppConfig {
  databaseUrl: string;
  port: number;
  host: string;
  nodeEnv: string;
  /**
   * Bounded retries when a rival transaction wins the exclusion constraint.
   * Each retry re-reads occupancy, so this is "how many tables may be sniped
   * out from under us before we give up", not blind repetition.
   */
  bookingMaxAttempts: number;
  /** How far around a lost slot we look for alternatives to offer. */
  alternativeWindowMinutes: number;
  /** Idempotency keys older than this are treated as expired. */
  idempotencyRetentionHours: number;
  /**
   * How far ahead a diner may book. Inventory is finite and cancellation is
   * free, so an unbounded horizon is an open invitation to squat next New
   * Year's Eve today. A real deployment sets this per restaurant.
   */
  maxAdvanceDays: number;
}

function int(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    databaseUrl:
      env.DATABASE_URL ?? 'postgres://ontopo:ontopo@localhost:5433/ontopo',
    port: int(env.PORT, 4000),
    host: env.HOST ?? '0.0.0.0',
    nodeEnv: env.NODE_ENV ?? 'development',
    bookingMaxAttempts: int(env.BOOKING_MAX_ATTEMPTS, 8),
    alternativeWindowMinutes: int(env.ALTERNATIVE_WINDOW_MINUTES, 120),
    idempotencyRetentionHours: int(env.IDEMPOTENCY_RETENTION_HOURS, 48),
    maxAdvanceDays: int(env.MAX_ADVANCE_DAYS, 60),
  };
}

export const config = loadConfig();
