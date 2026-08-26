import type { AddressInfo } from 'node:net';
import { DateTime } from 'luxon';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { pool, withTransaction } from '../src/db/pool.js';
import { clearLayoutCache } from '../src/domain/restaurants.js';

export const TIMEZONE = 'Asia/Jerusalem';

export async function resetDatabase(): Promise<void> {
  await pool.query(
    `TRUNCATE restaurants, reservations, idempotency_keys, waitlist_entries, outbox_events
     RESTART IDENTITY CASCADE`,
  );
  clearLayoutCache();
}

export interface TestRestaurantSpec {
  slug: string;
  tables: Array<{ code: string; capacity: number }>;
  adjacency?: Array<[string, string]>;
  opensAt?: string;
  lastSeatingAt?: string;
  maxTablesPerSeating?: number;
  maxPartySize?: number;
  timezone?: string;
  seatingRules?: Array<[number, number, number]>;
}

export interface TestRestaurant {
  id: number;
  slug: string;
  timezone: string;
  tableIds: Map<string, number>;
}

/**
 * Build an exact restaurant layout for a test. Tests that care about
 * contention need a room with a known, tiny number of options — arranging that
 * by hand beats bending the demo seed into shape.
 */
export async function createRestaurant(spec: TestRestaurantSpec): Promise<TestRestaurant> {
  const timezone = spec.timezone ?? TIMEZONE;
  return withTransaction(async (client) => {
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO restaurants
         (slug, name, timezone, opens_at, last_seating_at, max_party_size, max_tables_per_seating)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        spec.slug,
        spec.slug,
        timezone,
        spec.opensAt ?? '18:00',
        spec.lastSeatingAt ?? '22:00',
        spec.maxPartySize ?? 12,
        spec.maxTablesPerSeating ?? 3,
      ],
    );
    const id = rows[0]!.id;

    for (const [min, max, minutes] of spec.seatingRules ?? [
      [1, 2, 90],
      [3, 4, 120],
      [5, 30, 150],
    ]) {
      await client.query(
        `INSERT INTO seating_rules (restaurant_id, min_party_size, max_party_size, duration_minutes)
         VALUES ($1,$2,$3,$4)`,
        [id, min, max, minutes],
      );
    }

    const tableIds = new Map<string, number>();
    for (const table of spec.tables) {
      const inserted = await client.query<{ id: number }>(
        `INSERT INTO restaurant_tables (restaurant_id, code, capacity) VALUES ($1,$2,$3) RETURNING id`,
        [id, table.code, table.capacity],
      );
      tableIds.set(table.code, inserted.rows[0]!.id);
    }

    for (const [a, b] of spec.adjacency ?? []) {
      await client.query(
        `INSERT INTO table_adjacencies (restaurant_id, table_a_id, table_b_id)
         VALUES ($1, least($2::bigint,$3::bigint), greatest($2::bigint,$3::bigint))`,
        [id, tableIds.get(a)!, tableIds.get(b)!],
      );
    }

    clearLayoutCache();
    return { id, slug: spec.slug, timezone, tableIds };
  });
}

/** A restaurant-local wall-clock time on a day safely in the future. */
export function futureSlot(
  time: string,
  options: { daysAhead?: number; timezone?: string } = {},
): Date {
  const [hour = '20', minute = '0'] = time.split(':');
  return DateTime.now()
    .setZone(options.timezone ?? TIMEZONE)
    .plus({ days: options.daysAhead ?? 7 })
    .set({ hour: Number(hour), minute: Number(minute), second: 0, millisecond: 0 })
    .toJSDate();
}

export function futureDate(options: { daysAhead?: number; timezone?: string } = {}): string {
  return DateTime.now()
    .setZone(options.timezone ?? TIMEZONE)
    .plus({ days: options.daysAhead ?? 7 })
    .toISODate()!;
}

/**
 * A real HTTP server on an ephemeral port. The concurrency test fires genuine
 * parallel HTTP requests through it — same path production traffic takes.
 */
export interface TestServer {
  app: FastifyInstance;
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startServer(): Promise<TestServer> {
  const app = await buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address() as AddressInfo;
  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => app.close(),
  };
}

export interface BookRequest {
  slug: string;
  partySize: number;
  startsAt: Date;
  dinerKey: string;
  idempotencyKey: string;
  guestName?: string;
  notes?: string;
}

export async function postReservation(
  baseUrl: string,
  request: BookRequest,
): Promise<{ status: number; body: any; replayed: boolean }> {
  const response = await fetch(`${baseUrl}/api/restaurants/${request.slug}/reservations`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-diner-key': request.dinerKey,
      'idempotency-key': request.idempotencyKey,
    },
    body: JSON.stringify({
      partySize: request.partySize,
      startsAt: request.startsAt.toISOString(),
      guestName: request.guestName ?? request.dinerKey,
      ...(request.notes === undefined ? {} : { notes: request.notes }),
    }),
  });
  const body = await response.json();
  if (response.status >= 500) {
    // Never let a 500 hide inside a "not 201" assertion — that is exactly how
    // the deadlock bug in docs/notes.md stayed invisible for a while.
    console.error('[test] server error during booking', response.status, JSON.stringify(body));
  }
  return {
    status: response.status,
    body,
    replayed: response.headers.get('idempotent-replay') === 'true',
  };
}

export async function countOverlappingOccupations(): Promise<number> {
  // Independent proof: ask the database itself whether any two occupation rows
  // for the same table overlap. Should be structurally impossible — this is the
  // belt to the exclusion constraint's braces.
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM table_occupations a
       JOIN table_occupations b
         ON a.table_id = b.table_id AND a.id < b.id AND a.during && b.during`,
  );
  return rows[0]?.count ?? 0;
}

export async function confirmedReservationCount(startsAt: Date): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM reservations
      WHERE starts_at = $1 AND status = 'confirmed'`,
    [startsAt.toISOString()],
  );
  return rows[0]?.count ?? 0;
}
