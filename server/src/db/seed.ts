import { DateTime } from 'luxon';
import { pool, withTransaction, closePool } from './pool.js';
import { isMain } from '../lib/is-main.js';
import { allocateSeating } from '../domain/booking.js';
import { clearLayoutCache, getLayout } from '../domain/restaurants.js';
import { addMinutes, seatingDurationMinutes } from '../domain/time.js';

interface TableSeed {
  code: string;
  capacity: number;
  section: string;
}

interface RestaurantSeed {
  slug: string;
  name: string;
  cuisine: string;
  neighborhood: string;
  timezone: string;
  opensAt: string;
  lastSeatingAt: string;
  maxPartySize: number;
  maxTablesPerSeating: number;
  tables: TableSeed[];
  /** Which tables can physically be pushed together. */
  adjacency: Array<[string, string]>;
}

/**
 * The demo restaurant: 10 tables, deliberately shaped so combinations matter.
 * Four 2-tops in a row along the window mean a party of four can be seated as
 * 2+2 when both real 4-tops are gone — the case a seat counter gets wrong.
 */
const RESTAURANTS: RestaurantSeed[] = [
  {
    slug: 'the-blue-door',
    name: 'The Blue Door',
    cuisine: 'Modern Levantine',
    neighborhood: 'Neve Tzedek, Tel Aviv',
    timezone: 'Asia/Jerusalem',
    opensAt: '18:00',
    lastSeatingAt: '22:00',
    maxPartySize: 10,
    maxTablesPerSeating: 3,
    tables: [
      { code: 'T1', capacity: 2, section: 'Window' },
      { code: 'T2', capacity: 2, section: 'Window' },
      { code: 'T3', capacity: 2, section: 'Window' },
      { code: 'T4', capacity: 2, section: 'Window' },
      { code: 'T5', capacity: 4, section: 'Main room' },
      { code: 'T6', capacity: 4, section: 'Main room' },
      { code: 'T7', capacity: 4, section: 'Main room' },
      { code: 'T8', capacity: 4, section: 'Courtyard' },
      { code: 'T9', capacity: 6, section: 'Courtyard' },
      { code: 'T10', capacity: 2, section: 'Bar' },
    ],
    adjacency: [
      // The window row: T1-T2-T3-T4 in a line.
      ['T1', 'T2'],
      ['T2', 'T3'],
      ['T3', 'T4'],
      // Two 4-tops that can be joined into an 8.
      ['T5', 'T6'],
      // Courtyard: a 4-top next to the 6-top gives a 10-top for big parties.
      ['T8', 'T9'],
      ['T7', 'T8'],
    ],
    // T10 (the bar 2-top) is deliberately isolated: it can never be combined.
  },
  {
    // A second restaurant exists only to prove nothing is hardcoded to one:
    // different hours, different layout, different combination rules.
    slug: 'osteria-nord',
    name: 'Osteria Nord',
    cuisine: 'Northern Italian',
    neighborhood: 'Florentin, Tel Aviv',
    timezone: 'Asia/Jerusalem',
    opensAt: '17:30',
    lastSeatingAt: '21:30',
    maxPartySize: 6,
    maxTablesPerSeating: 2,
    tables: [
      { code: 'A1', capacity: 2, section: 'Front' },
      { code: 'A2', capacity: 2, section: 'Front' },
      { code: 'A3', capacity: 4, section: 'Back' },
      { code: 'A4', capacity: 4, section: 'Back' },
      { code: 'A5', capacity: 6, section: 'Back' },
    ],
    adjacency: [
      ['A1', 'A2'],
      ['A3', 'A4'],
    ],
  },
];

/** Assignment default ladder, stored as data so it is per-restaurant tunable. */
const SEATING_RULES: Array<[number, number, number]> = [
  [1, 2, 90],
  [3, 4, 120],
  [5, 30, 150],
];

export interface SeedOptions {
  /** Skip entirely if the database already has restaurants. */
  onlyIfEmpty?: boolean;
  /**
   * Pre-book part of tonight's prime time so the UI demo shows real scarcity
   * (sold-out slots, "last table left"). Tests seed without it.
   */
  withDemoBookings?: boolean;
  log?: (message: string) => void;
}

export async function seed(options: SeedOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const withDemoBookings = options.withDemoBookings ?? true;

  if (options.onlyIfEmpty) {
    const { rows } = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM restaurants',
    );
    if ((rows[0]?.count ?? 0) > 0) {
      log('[seed] restaurants already present — skipping');
      return;
    }
  }

  await withTransaction(async (client) => {
    // Idempotent from a clean slate: truncate, then insert. Cascades clear
    // reservations and occupations with the restaurants.
    await client.query(
      'TRUNCATE restaurants, reservations, idempotency_keys, waitlist_entries, outbox_events RESTART IDENTITY CASCADE',
    );

    for (const spec of RESTAURANTS) {
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO restaurants
           (slug, name, cuisine, neighborhood, timezone, opens_at, last_seating_at,
            max_party_size, max_tables_per_seating)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [
          spec.slug,
          spec.name,
          spec.cuisine,
          spec.neighborhood,
          spec.timezone,
          spec.opensAt,
          spec.lastSeatingAt,
          spec.maxPartySize,
          spec.maxTablesPerSeating,
        ],
      );
      const restaurantId = rows[0]!.id;

      for (const [min, max, minutes] of SEATING_RULES) {
        await client.query(
          `INSERT INTO seating_rules (restaurant_id, min_party_size, max_party_size, duration_minutes)
           VALUES ($1,$2,$3,$4)`,
          [restaurantId, min, max, minutes],
        );
      }

      const tableIds = new Map<string, number>();
      for (const table of spec.tables) {
        const inserted = await client.query<{ id: number }>(
          `INSERT INTO restaurant_tables (restaurant_id, code, capacity, section)
           VALUES ($1,$2,$3,$4) RETURNING id`,
          [restaurantId, table.code, table.capacity, table.section],
        );
        tableIds.set(table.code, inserted.rows[0]!.id);
      }

      for (const [a, b] of spec.adjacency) {
        const idA = tableIds.get(a)!;
        const idB = tableIds.get(b)!;
        await client.query(
          `INSERT INTO table_adjacencies (restaurant_id, table_a_id, table_b_id)
           VALUES ($1, least($2::bigint, $3::bigint), greatest($2::bigint, $3::bigint))`,
          [restaurantId, idA, idB],
        );
      }

      log(`[seed] ${spec.name}: ${spec.tables.length} tables, ${spec.adjacency.length} adjacencies`);
    }
  });

  clearLayoutCache();

  if (withDemoBookings) await seedDemoBookings(log);
  log('[seed] done');
}

/**
 * Fill most of tonight's 20:00 at The Blue Door so the demo opens on a realistic
 * holiday-eve picture instead of a suspiciously empty grid.
 */
async function seedDemoBookings(log: (message: string) => void): Promise<void> {
  const layout = await getLayout('the-blue-door');
  const zone = layout.restaurant.timezone;
  const today = DateTime.now().setZone(zone);
  // If prime time has already passed locally, seed tomorrow instead so the demo
  // always has something to look at.
  const day = today.hour >= 20 ? today.plus({ days: 1 }) : today;

  const bookings: Array<{ time: string; partySize: number; name: string }> = [
    { time: '20:00', partySize: 2, name: 'Noa Barkai' },
    { time: '20:00', partySize: 4, name: 'Daniel Ohayon' },
    { time: '20:00', partySize: 6, name: 'The Levi family' },
    { time: '20:00', partySize: 4, name: 'Maya Gross' },
    { time: '20:00', partySize: 2, name: 'Yotam Peled' },
    { time: '20:00', partySize: 2, name: 'Rina Adler' },
    { time: '20:00', partySize: 4, name: 'Iris Kaplan' },
    { time: '20:00', partySize: 2, name: 'Eitan Cohen' },
    { time: '19:45', partySize: 4, name: 'Tomer Shani' },
    { time: '21:00', partySize: 2, name: 'Avigail Stern' },
  ];

  let seated = 0;
  for (const booking of bookings) {
    const [hour = '20', minute = '0'] = booking.time.split(':');
    const startsAt = day
      .set({ hour: Number(hour), minute: Number(minute), second: 0, millisecond: 0 })
      .toJSDate();
    const duration = seatingDurationMinutes(layout.seatingRules, booking.partySize);

    const placed = await withTransaction(async (client) => {
      const inserted = await client.query<{ id: number }>(
        `INSERT INTO reservations
           (restaurant_id, party_size, starts_at, ends_at, diner_key, guest_name, origin)
         VALUES ($1,$2,$3,$4,$5,$6,'diner') RETURNING id`,
        [
          layout.restaurant.id,
          booking.partySize,
          startsAt.toISOString(),
          addMinutes(startsAt, duration).toISOString(),
          `seed-${booking.name.toLowerCase().replace(/\W+/g, '-')}`,
          booking.name,
        ],
      );
      // Seed data goes through the same allocator as real traffic, so the demo
      // can never contain a seating the booking path would refuse to make.
      const group = await allocateSeating(client, {
        layout,
        partySize: booking.partySize,
        window: { start: startsAt, end: addMinutes(startsAt, duration) },
        reservationId: inserted.rows[0]!.id,
      });
      if (!group) throw new Error('SEED_NO_CAPACITY');
      return true;
    }).catch((error: Error) => {
      if (error.message === 'SEED_NO_CAPACITY') return false;
      throw error;
    });

    if (placed) seated += 1;
  }
  log(`[seed] demo bookings on ${day.toISODate()}: ${seated}/${bookings.length} seated`);
}

if (isMain(import.meta.url)) {
  seed()
    .then(() => closePool())
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
