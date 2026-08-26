/**
 * Every failure the API returns on purpose is an ApiError. Anything else is a
 * bug and becomes a 500 with a request id — we never leak internals to diners.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ?? {}),
      },
    };
  }
}

export const notFound = (message: string, code = 'NOT_FOUND') =>
  new ApiError(404, code, message);

export const badRequest = (
  message: string,
  code = 'BAD_REQUEST',
  details?: Record<string, unknown>,
) => new ApiError(400, code, message, details);

export const conflict = (
  message: string,
  code: string,
  details?: Record<string, unknown>,
) => new ApiError(409, code, message, details);

/** PostgreSQL SQLSTATE codes we react to by name rather than by string match. */
export const PG = {
  EXCLUSION_VIOLATION: '23P01',
  UNIQUE_VIOLATION: '23505',
  SERIALIZATION_FAILURE: '40001',
  DEADLOCK_DETECTED: '40P01',
  LOCK_NOT_AVAILABLE: '55P03',
  QUERY_CANCELED: '57014',
} as const;

/**
 * Codes that mean "the database was too busy right now", not "your request was
 * wrong". They deserve a retryable 503 and a designed "high demand" screen —
 * never a 500 (docs/architecture.md §3, F1).
 */
export const OVERLOAD_CODES: string[] = [
  PG.LOCK_NOT_AVAILABLE,
  PG.QUERY_CANCELED,
  PG.DEADLOCK_DETECTED,
  PG.SERIALIZATION_FAILURE,
];

export function isPgError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === code
  );
}

export function pgConstraint(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'constraint' in error) {
    return (error as { constraint?: string }).constraint;
  }
  return undefined;
}
