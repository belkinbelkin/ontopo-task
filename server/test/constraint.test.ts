import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, pool } from '../src/db/pool.js';
import { PG, isPgError } from '../src/lib/errors.js';
import { createRestaurant, futureSlot, resetDatabase } from './helpers.js';

/**
 * The safety property, tested at the layer that actually owns it.
 *
 * The API path serialises writes per restaurant with an advisory lock, which is
 * good for latency but would hide a broken constraint. These tests go around
 * the application entirely and hammer the schema with raw SQL: whatever else
 * changes in this codebase, PostgreSQL itself must refuse to seat two parties
 * at one table at overlapping times.
 *
 * That is the difference between "our code is careful" and "this cannot happen".
 */
describe('the database refuses overlapping seatings, whatever the caller does', () => {
  afterAll(async () => {
    await closePool();
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  async function setupOneTable() {
    const restaurant = await createRestaurant({
      slug: `raw-sql-${Date.now()}`,
      tables: [{ code: 'R1', capacity: 2 }],
    });
    const tableId = restaurant.tableIds.get('R1')!;
    const start = futureSlot('20:00');
    const mkReservation = async (name: string) => {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO reservations
           (restaurant_id, party_size, starts_at, ends_at, diner_key, guest_name)
         VALUES ($1, 2, $2, $2::timestamptz + interval '90 minutes', $3, $3)
         RETURNING id`,
        [restaurant.id, start.toISOString(), name],
      );
      return rows[0]!.id;
    };
    return { restaurant, tableId, start, mkReservation };
  }

  it('rejects the second of two overlapping inserts, even in separate transactions', async () => {
    const { restaurant, tableId, start, mkReservation } = await setupOneTable();
    const reservationA = await mkReservation('raw-a');
    const reservationB = await mkReservation('raw-b');

    const clientA = await pool.connect();
    const clientB = await pool.connect();
    try {
      await clientA.query('BEGIN');
      await clientB.query('BEGIN');

      const window = `[${start.toISOString()},${new Date(start.getTime() + 90 * 60_000).toISOString()})`;

      await clientA.query(
        `INSERT INTO table_occupations (restaurant_id, table_id, reservation_id, during)
         VALUES ($1, $2, $3, $4::tstzrange)`,
        [restaurant.id, tableId, reservationA, window],
      );

      // B's insert overlaps A's uncommitted row. PostgreSQL blocks it until A
      // resolves, then decides — this is the moment the whole design rests on.
      const bInsert = clientB.query(
        `INSERT INTO table_occupations (restaurant_id, table_id, reservation_id, during)
         VALUES ($1, $2, $3, $4::tstzrange)`,
        [restaurant.id, tableId, reservationB, window],
      );

      await clientA.query('COMMIT');

      await expect(bInsert).rejects.toMatchObject({ code: PG.EXCLUSION_VIOLATION });
      await clientB.query('ROLLBACK');
    } finally {
      clientA.release();
      clientB.release();
    }

    const { rows } = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM table_occupations',
    );
    expect(rows[0]!.count).toBe(1);
  });

  it('rejects a partial overlap, not just an identical window', async () => {
    // A seat counter or an "is this exact slot taken?" check passes here and
    // still double-books: 20:00-21:30 and 21:00-22:30 are different slots that
    // cannot share a table.
    const { restaurant, tableId, start, mkReservation } = await setupOneTable();
    const first = await mkReservation('overlap-a');
    const second = await mkReservation('overlap-b');
    const later = new Date(start.getTime() + 60 * 60_000);

    await pool.query(
      `INSERT INTO table_occupations (restaurant_id, table_id, reservation_id, during)
       VALUES ($1, $2, $3, tstzrange($4, $4::timestamptz + interval '90 minutes'))`,
      [restaurant.id, tableId, first, start.toISOString()],
    );

    await expect(
      pool.query(
        `INSERT INTO table_occupations (restaurant_id, table_id, reservation_id, during)
         VALUES ($1, $2, $3, tstzrange($4, $4::timestamptz + interval '90 minutes'))`,
        [restaurant.id, tableId, second, later.toISOString()],
      ),
    ).rejects.toMatchObject({ code: PG.EXCLUSION_VIOLATION });
  });

  it('allows a back-to-back seating that starts exactly when the previous ends', async () => {
    // Ranges are half-open on purpose: a 20:00-21:30 seating must not block
    // 21:30. Getting this wrong quietly costs a restaurant a turn every night.
    const { restaurant, tableId, start, mkReservation } = await setupOneTable();
    const first = await mkReservation('btb-a');
    const second = await mkReservation('btb-b');
    const backToBack = new Date(start.getTime() + 90 * 60_000);

    await pool.query(
      `INSERT INTO table_occupations (restaurant_id, table_id, reservation_id, during)
       VALUES ($1, $2, $3, tstzrange($4, $4::timestamptz + interval '90 minutes'))`,
      [restaurant.id, tableId, first, start.toISOString()],
    );
    await pool.query(
      `INSERT INTO table_occupations (restaurant_id, table_id, reservation_id, during)
       VALUES ($1, $2, $3, tstzrange($4, $4::timestamptz + interval '90 minutes'))`,
      [restaurant.id, tableId, second, backToBack.toISOString()],
    );

    const { rows } = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM table_occupations',
    );
    expect(rows[0]!.count).toBe(2);
  });

  it('survives a burst of raw concurrent inserts with no application logic at all', async () => {
    // No allocator, no advisory lock, no retry loop: N connections all try to
    // claim the same table for the same window at once, straight over SQL.
    //
    // N is kept just under the connection-pool size on purpose. Above it, the
    // test measures pool starvation rather than the constraint — which is how
    // it flaked at 50 before this comment existed.
    const { restaurant, tableId, start } = await setupOneTable();
    const window = `[${start.toISOString()},${new Date(start.getTime() + 90 * 60_000).toISOString()})`;
    const CONTENDERS = 25;

    // Reservation rows first, so the concurrent part is purely the insert that
    // the exclusion constraint has to arbitrate.
    const reservationIds: number[] = [];
    for (let i = 0; i < CONTENDERS; i += 1) {
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO reservations
           (restaurant_id, party_size, starts_at, ends_at, diner_key, guest_name)
         VALUES ($1, 2, $2, $2::timestamptz + interval '90 minutes', $3, $3)
         RETURNING id`,
        [restaurant.id, start.toISOString(), `brute-${i}`],
      );
      reservationIds.push(rows[0]!.id);
    }

    const attempts = await Promise.all(
      reservationIds.map(async (reservationId) => {
        try {
          await pool.query(
            `INSERT INTO table_occupations (restaurant_id, table_id, reservation_id, during)
             VALUES ($1, $2, $3, $4::tstzrange)`,
            [restaurant.id, tableId, reservationId, window],
          );
          return 'won';
        } catch (error) {
          // Without the advisory lock a loser is either rejected outright
          // (23P01) or chosen as a deadlock victim (40P01). Both mean
          // "did not book", which is the only thing that matters here.
          if (
            isPgError(error, PG.EXCLUSION_VIOLATION) ||
            isPgError(error, PG.DEADLOCK_DETECTED)
          ) {
            return 'lost';
          }
          throw error;
        }
      }),
    );

    expect(attempts.filter((a) => a === 'won')).toHaveLength(1);
    const { rows } = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM table_occupations',
    );
    expect(rows[0]!.count).toBe(1);
  });
});
