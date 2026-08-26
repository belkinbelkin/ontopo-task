import type { Db } from '../db/pool.js';
import { pool } from '../db/pool.js';
import { notFound } from '../lib/errors.js';
import { buildTableGroups } from './allocation.js';
import type { RestaurantLayout } from './types.js';

interface RestaurantRow {
  id: number;
  slug: string;
  name: string;
  cuisine: string | null;
  neighborhood: string | null;
  timezone: string;
  opens_at: string;
  last_seating_at: string;
  slot_interval_minutes: number;
  max_party_size: number;
  max_tables_per_seating: number;
}

/**
 * Layout (tables, adjacency, policies) changes on the order of once a month;
 * availability changes every second. Caching it in the process removes three
 * queries from every request and is safe with a short TTL — in production this
 * becomes a shared cache invalidated by an outbox `layout.changed` event.
 */
const LAYOUT_TTL_MS = 30_000;
const layoutCache = new Map<string, { layout: RestaurantLayout; expiresAt: number }>();

export function clearLayoutCache(): void {
  layoutCache.clear();
}

export async function listRestaurants(db: Db = pool) {
  const { rows } = await db.query<RestaurantRow & { table_count: number; seats: number }>(
    `SELECT r.*,
            count(t.id)::int          AS table_count,
            coalesce(sum(t.capacity), 0)::int AS seats
       FROM restaurants r
       LEFT JOIN restaurant_tables t ON t.restaurant_id = r.id
      GROUP BY r.id
      ORDER BY r.name`,
  );
  return rows.map((row) => ({
    slug: row.slug,
    name: row.name,
    cuisine: row.cuisine,
    neighborhood: row.neighborhood,
    timezone: row.timezone,
    opensAt: row.opens_at.slice(0, 5),
    lastSeatingAt: row.last_seating_at.slice(0, 5),
    slotIntervalMinutes: row.slot_interval_minutes,
    maxPartySize: row.max_party_size,
    tableCount: row.table_count,
    seats: row.seats,
  }));
}

export async function getLayout(
  slug: string,
  db: Db = pool,
  options: { fresh?: boolean } = {},
): Promise<RestaurantLayout> {
  const cached = layoutCache.get(slug);
  if (!options.fresh && cached && cached.expiresAt > Date.now()) return cached.layout;

  const { rows } = await db.query<RestaurantRow>(
    'SELECT * FROM restaurants WHERE slug = $1',
    [slug],
  );
  const row = rows[0];
  if (!row) throw notFound(`No restaurant with slug "${slug}"`, 'RESTAURANT_NOT_FOUND');

  const [tablesResult, adjacencyResult, rulesResult] = await Promise.all([
    db.query<{
      id: number;
      code: string;
      capacity: number;
      seats_lost_when_combined: number;
      section: string | null;
    }>(
      `SELECT id, code, capacity, seats_lost_when_combined, section
         FROM restaurant_tables WHERE restaurant_id = $1 ORDER BY code`,
      [row.id],
    ),
    db.query<{ table_a_id: number; table_b_id: number }>(
      'SELECT table_a_id, table_b_id FROM table_adjacencies WHERE restaurant_id = $1',
      [row.id],
    ),
    db.query<{ min_party_size: number; max_party_size: number; duration_minutes: number }>(
      `SELECT min_party_size, max_party_size, duration_minutes
         FROM seating_rules WHERE restaurant_id = $1 ORDER BY min_party_size`,
      [row.id],
    ),
  ]);

  const tables = tablesResult.rows.map((t) => ({
    id: t.id,
    code: t.code,
    capacity: t.capacity,
    seatsLostWhenCombined: t.seats_lost_when_combined,
    section: t.section,
  }));

  const layout: RestaurantLayout = {
    restaurant: {
      id: row.id,
      slug: row.slug,
      name: row.name,
      cuisine: row.cuisine,
      neighborhood: row.neighborhood,
      timezone: row.timezone,
      opensAt: row.opens_at,
      lastSeatingAt: row.last_seating_at,
      slotIntervalMinutes: row.slot_interval_minutes,
      maxPartySize: row.max_party_size,
      maxTablesPerSeating: row.max_tables_per_seating,
    },
    tables,
    seatingRules: rulesResult.rows.map((r) => ({
      minPartySize: r.min_party_size,
      maxPartySize: r.max_party_size,
      durationMinutes: r.duration_minutes,
    })),
    groups: buildTableGroups(
      tables,
      adjacencyResult.rows.map((a) => [a.table_a_id, a.table_b_id] as [number, number]),
      row.max_tables_per_seating,
    ),
  };

  layoutCache.set(slug, { layout, expiresAt: Date.now() + LAYOUT_TTL_MS });
  return layout;
}
