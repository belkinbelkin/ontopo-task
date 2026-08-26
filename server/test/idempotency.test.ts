import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, pool } from '../src/db/pool.js';
import { bookingMetrics } from '../src/domain/booking.js';
import {
  createRestaurant,
  futureSlot,
  postReservation,
  resetDatabase,
  startServer,
  type TestServer,
} from './helpers.js';

/**
 * "The network died after the server had already written."
 *
 * The client cannot tell a lost response from a lost request, so it retries.
 * The contract: a retry carrying the same Idempotency-Key returns the original
 * reservation and never creates a second one.
 */
describe('idempotency', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(async () => {
    await server.close();
    await closePool();
  });
  beforeEach(async () => {
    await resetDatabase();
    bookingMetrics.reset();
    await createRestaurant({
      slug: 'idem',
      tables: [
        { code: 'I1', capacity: 2 },
        { code: 'I2', capacity: 4 },
      ],
    });
  });

  const base = (overrides: Partial<Parameters<typeof postReservation>[1]> = {}) => ({
    slug: 'idem',
    partySize: 2,
    startsAt: futureSlot('20:00'),
    dinerKey: 'diner-idem-0001',
    idempotencyKey: 'idem-key-0001',
    guestName: 'Retry Rachel',
    ...overrides,
  });

  it('returns the original reservation when the request is retried', async () => {
    const first = await postReservation(server.baseUrl, base());
    expect(first.status).toBe(201);
    expect(first.replayed).toBe(false);

    const retry = await postReservation(server.baseUrl, base());
    expect(retry.status).toBe(201);
    expect(retry.replayed).toBe(true);
    expect(retry.body.reservation.publicId).toBe(first.body.reservation.publicId);
    // Same tables, same times — a byte-for-byte replay of the stored response.
    expect(retry.body).toEqual(first.body);

    const { rows } = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM reservations WHERE status = 'confirmed'",
    );
    expect(rows[0]!.count).toBe(1);
  });

  it('creates exactly one reservation when the retry arrives in parallel', async () => {
    // The interesting case: the client gave up and retried while the first
    // request was still inside its transaction.
    const results = await Promise.all(
      Array.from({ length: 12 }, () => postReservation(server.baseUrl, base())),
    );

    expect(results.every((r) => r.status === 201)).toBe(true);
    const ids = new Set(results.map((r) => r.body.reservation.publicId));
    expect(ids.size).toBe(1);
    // Exactly one did the work; the rest replayed it.
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);

    const { rows } = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM reservations',
    );
    expect(rows[0]!.count).toBe(1);
  });

  it('replays a lost-the-race 409 instead of retrying the booking', async () => {
    // Fill both tables at 20:00 so the next party of two cannot be seated.
    await postReservation(
      server.baseUrl,
      base({ dinerKey: 'diner-fill-a-01', idempotencyKey: 'fill-key-a-01' }),
    );
    await postReservation(
      server.baseUrl,
      base({ dinerKey: 'diner-fill-b-01', idempotencyKey: 'fill-key-b-01', partySize: 4 }),
    );

    const loser = base({ dinerKey: 'diner-loser-001', idempotencyKey: 'loser-key-001' });
    const first = await postReservation(server.baseUrl, loser);
    expect(first.status).toBe(409);
    expect(first.body.error.code).toBe('SLOT_UNAVAILABLE');

    const retry = await postReservation(server.baseUrl, loser);
    expect(retry.status).toBe(409);
    expect(retry.replayed).toBe(true);
    expect(retry.body).toEqual(first.body);
  });

  it('rejects a key reused for a different request instead of returning the wrong booking', async () => {
    await postReservation(server.baseUrl, base());

    const mismatched = await postReservation(
      server.baseUrl,
      base({ partySize: 4, guestName: 'Someone Else' }),
    );
    expect(mismatched.status).toBe(422);
    expect(mismatched.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  // `notes` is the one field a diner is likely to change and resubmit without
  // touching anything else ("...actually, make that a high chair"). If it were
  // left out of the fingerprint, that edit would silently replay the original
  // booking and the restaurant would never see the note.
  it('treats a changed note as a different request, not a retry', async () => {
    const first = await postReservation(server.baseUrl, base({ notes: 'Window table please' }));
    expect(first.status).toBe(201);

    const edited = await postReservation(server.baseUrl, base({ notes: 'High chair needed' }));
    expect(edited.status).toBe(422);
    expect(edited.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const genuineRetry = await postReservation(server.baseUrl, base({ notes: 'Window table please' }));
    expect(genuineRetry.status).toBe(201);
    expect(genuineRetry.replayed).toBe(true);
    expect(genuineRetry.body.reservation.publicId).toBe(first.body.reservation.publicId);
  });

  it('requires an idempotency key at all', async () => {
    const response = await fetch(`${server.baseUrl}/api/restaurants/idem/reservations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-diner-key': 'diner-no-key-01' },
      body: JSON.stringify({
        partySize: 2,
        startsAt: futureSlot('20:00').toISOString(),
        guestName: 'No Key Nancy',
      }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('stops the same diner double-booking from two tabs with two different keys', async () => {
    // Two tabs means two idempotency keys, so idempotency cannot help here.
    // The (diner_key, window) exclusion constraint is what catches it.
    const first = await postReservation(server.baseUrl, base());
    expect(first.status).toBe(201);

    const otherTab = await postReservation(
      server.baseUrl,
      base({ idempotencyKey: 'other-tab-key-1' }),
    );
    expect(otherTab.status).toBe(409);
    expect(otherTab.body.error.code).toBe('DUPLICATE_RESERVATION');
  });
});
