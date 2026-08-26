import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, pool } from '../src/db/pool.js';
import { bookingMetrics } from '../src/domain/booking.js';
import {
  confirmedReservationCount,
  countOverlappingOccupations,
  createRestaurant,
  futureSlot,
  postReservation,
  resetDatabase,
  startServer,
  type TestServer,
} from './helpers.js';

/**
 * THE test the assignment asks for: fire parallel requests at the same last
 * slot and prove exactly one of them wins.
 *
 * Everything here runs against a real PostgreSQL over real HTTP. No mocks, no
 * in-process shortcut — the guarantee being tested lives in the database, so
 * the test has to reach the database.
 */
describe('concurrency: two parallel requests for the last slot', () => {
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
  });

  it('lets exactly one of 30 simultaneous bookings take the only table', async () => {
    // One table, one party size that fits it: the slot can be sold exactly once.
    await createRestaurant({
      slug: 'last-table',
      tables: [{ code: 'X1', capacity: 2 }],
    });
    const startsAt = futureSlot('20:00');
    const CONTENDERS = 30;

    // Build every request first, then release them together, so they are in
    // flight at the same time rather than trickling out one per await.
    const attempts = Array.from({ length: CONTENDERS }, (_, i) => ({
      slug: 'last-table',
      partySize: 2,
      startsAt,
      dinerKey: `diner-${i}-${'x'.repeat(8)}`,
      idempotencyKey: `key-${i}-${'y'.repeat(8)}`,
    }));

    const results = await Promise.all(
      attempts.map((attempt) => postReservation(server.baseUrl, attempt)),
    );

    const created = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 409);

    expect(created).toHaveLength(1);
    expect(rejected).toHaveLength(CONTENDERS - 1);
    // Nobody gets a 500: losing a race is a designed outcome, not an incident.
    expect(results.every((r) => r.status === 201 || r.status === 409)).toBe(true);

    // And the losers are told what to do next, not just told "no".
    for (const loser of rejected) {
      expect(loser.body.error.code).toBe('SLOT_UNAVAILABLE');
      expect(loser.body.error).toHaveProperty('alternatives');
      expect(loser.body.error.waitlistAvailable).toBe(true);
    }

    // The database agrees with the HTTP responses.
    expect(await confirmedReservationCount(startsAt)).toBe(1);
    expect(await countOverlappingOccupations()).toBe(0);

    const { rows } = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM table_occupations',
    );
    expect(rows[0]!.count).toBe(1);

    // All 30 requests really did reach the booking path — none were rejected
    // early by validation or short-circuited by a cache.
    expect(bookingMetrics.attempts).toBe(CONTENDERS);
    expect(bookingMetrics.soldOut).toBe(CONTENDERS - 1);
  });

  it('sells every seat and not one more when the room has exactly N options', async () => {
    // Four independent 2-tops: four parties of two can be seated at 20:00, and
    // a fifth cannot — no matter how the 40 requests interleave.
    await createRestaurant({
      slug: 'four-deuces',
      tables: [
        { code: 'D1', capacity: 2 },
        { code: 'D2', capacity: 2 },
        { code: 'D3', capacity: 2 },
        { code: 'D4', capacity: 2 },
      ],
    });
    const startsAt = futureSlot('20:00');

    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        postReservation(server.baseUrl, {
          slug: 'four-deuces',
          partySize: 2,
          startsAt,
          dinerKey: `rush-diner-${i}-aaaa`,
          idempotencyKey: `rush-key-${i}-bbbb`,
        }),
      ),
    );

    expect(results.filter((r) => r.status === 201)).toHaveLength(4);
    expect(results.filter((r) => r.status === 409)).toHaveLength(36);
    expect(await countOverlappingOccupations()).toBe(0);

    // Each winner holds a distinct physical table.
    const tables = results
      .filter((r) => r.status === 201)
      .flatMap((r) => r.body.reservation.tables as string[]);
    expect(new Set(tables).size).toBe(4);
  });

  it('never seats two parties on overlapping windows of the same table', async () => {
    // Same table, staggered start times whose seating windows overlap.
    // A slot-counter implementation passes the previous tests and fails this one.
    await createRestaurant({
      slug: 'overlap-guard',
      tables: [{ code: 'S1', capacity: 2 }],
    });

    const times = ['19:45', '20:00', '20:15', '20:30', '20:45'];
    const results = await Promise.all(
      times.flatMap((time, t) =>
        Array.from({ length: 6 }, (_, i) =>
          postReservation(server.baseUrl, {
            slug: 'overlap-guard',
            partySize: 2,
            startsAt: futureSlot(time),
            dinerKey: `stagger-${t}-${i}-cccc`,
            idempotencyKey: `stagger-key-${t}-${i}-dddd`,
          }),
        ),
      ),
    );

    const created = results.filter((r) => r.status === 201);
    // A 90-minute seating from any of these starts overlaps all the others,
    // so exactly one booking can exist across the whole staggered set.
    expect(created).toHaveLength(1);
    expect(await countOverlappingOccupations()).toBe(0);
  });

  it('resolves contention for a combined table atomically (2+2 or nothing)', async () => {
    // Party of four can only be seated by joining C1+C2. Parties of two compete
    // for the same physical tables at the same time. Whatever the interleaving,
    // we must never end up with a four-top half-seated.
    await createRestaurant({
      slug: 'combo-contention',
      tables: [
        { code: 'C1', capacity: 2 },
        { code: 'C2', capacity: 2 },
      ],
      adjacency: [['C1', 'C2']],
    });
    const startsAt = futureSlot('20:00');

    const requests = [
      ...Array.from({ length: 10 }, (_, i) => ({ partySize: 4, i, tag: 'quad' })),
      ...Array.from({ length: 10 }, (_, i) => ({ partySize: 2, i, tag: 'duo' })),
    ];
    const results = await Promise.all(
      requests.map((r) =>
        postReservation(server.baseUrl, {
          slug: 'combo-contention',
          partySize: r.partySize,
          startsAt,
          dinerKey: `${r.tag}-${r.i}-eeee`,
          idempotencyKey: `${r.tag}-key-${r.i}-ffff`,
        }),
      ),
    );

    const winners = results.filter((r) => r.status === 201);
    const seatsSold = winners.reduce(
      (sum, r) => sum + (r.body.reservation.partySize as number),
      0,
    );

    // Either one party of four (using both tables) or up to two parties of two.
    expect(seatsSold).toBeLessThanOrEqual(4);
    expect(await countOverlappingOccupations()).toBe(0);

    const quadWinners = winners.filter((r) => r.body.reservation.partySize === 4);
    if (quadWinners.length > 0) {
      expect(quadWinners).toHaveLength(1);
      // The combination is all-or-nothing: both tables, one reservation.
      expect(quadWinners[0]!.body.reservation.tables.sort()).toEqual(['C1', 'C2']);
      expect(winners).toHaveLength(1);
    }
  });
});
