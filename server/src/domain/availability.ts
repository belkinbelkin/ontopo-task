import type { PoolClient } from 'pg';
import type { Db } from '../db/pool.js';
import { pool } from '../db/pool.js';
import {
  countDisjointOptions,
  pickAssignment,
  type OccupancyIndex,
} from './allocation.js';
import { addMinutes, localDate, seatingDurationMinutes, slotGrid } from './time.js';
import type { Interval, RestaurantLayout } from './types.js';

export interface AvailabilitySlot {
  /** Restaurant-local "HH:mm". */
  time: string;
  startsAt: string;
  endsAt: string;
  available: boolean;
  /** null when unavailable; otherwise how many more parties of this size fit. */
  optionsRemaining: number | null;
  reason?: 'past' | 'occupied';
}

export interface AvailabilityResult {
  date: string;
  partySize: number;
  seatingDurationMinutes: number;
  slots: AvailabilitySlot[];
}

/**
 * Load every occupied interval that could touch the given window, indexed by
 * table. One query per availability request — the read path never re-runs the
 * allocation transaction.
 *
 * At platform scale this result is what the Redis availability cache holds
 * (architecture doc §1.1); the seam is here and nowhere else.
 */
export async function loadOccupancy(
  db: Db,
  restaurantId: number,
  window: Interval,
): Promise<OccupancyIndex> {
  const { rows } = await db.query<{ table_id: number; starts: Date; ends: Date }>(
    `SELECT table_id,
            lower(during) AS starts,
            upper(during) AS ends
       FROM table_occupations
      WHERE restaurant_id = $1
        AND during && tstzrange($2, $3, '[)')`,
    [restaurantId, window.start.toISOString(), window.end.toISOString()],
  );

  const index: OccupancyIndex = new Map();
  for (const row of rows) {
    const list = index.get(row.table_id);
    const interval = { start: new Date(row.starts), end: new Date(row.ends) };
    if (list) list.push(interval);
    else index.set(row.table_id, [interval]);
  }
  return index;
}

export interface AvailabilityOptions {
  /** "Now" for the past-slot filter; injectable so tests are not clock-flaky. */
  now?: Date;
  /** Slots starting sooner than this are not sellable. */
  minLeadMinutes?: number;
  db?: Db;
}

/**
 * Availability for one restaurant, one date, one party size.
 *
 * This is the allocation question, not a seat count: a time is available only
 * if some table or adjacent combination is free for the *entire* seating
 * window that this party size implies.
 */
export async function getAvailability(
  layout: RestaurantLayout,
  isoDate: string,
  partySize: number,
  options: AvailabilityOptions = {},
): Promise<AvailabilityResult> {
  const db = options.db ?? pool;
  const now = options.now ?? new Date();
  const minLead = options.minLeadMinutes ?? 0;
  const duration = seatingDurationMinutes(layout.seatingRules, partySize);

  const slots = slotGrid(layout.restaurant, isoDate);
  if (slots.length === 0) {
    return { date: isoDate, partySize, seatingDurationMinutes: duration, slots: [] };
  }

  // One read covering the whole service day plus the longest possible seating.
  const dayWindow: Interval = {
    start: slots[0]!.startsAt,
    end: addMinutes(slots[slots.length - 1]!.startsAt, duration),
  };
  const occupancy = await loadOccupancy(db, layout.restaurant.id, dayWindow);

  const cutoff = addMinutes(now, minLead);
  const result: AvailabilitySlot[] = slots.map((slot) => {
    const window: Interval = {
      start: slot.startsAt,
      end: addMinutes(slot.startsAt, duration),
    };
    if (slot.startsAt < cutoff) {
      return {
        time: slot.localTime,
        startsAt: window.start.toISOString(),
        endsAt: window.end.toISOString(),
        available: false,
        optionsRemaining: null,
        reason: 'past',
      };
    }
    const assignment = pickAssignment(layout.groups, partySize, window, occupancy);
    return {
      time: slot.localTime,
      startsAt: window.start.toISOString(),
      endsAt: window.end.toISOString(),
      available: assignment !== null,
      optionsRemaining: assignment
        ? countDisjointOptions(layout.groups, partySize, window, occupancy)
        : null,
      ...(assignment ? {} : { reason: 'occupied' as const }),
    };
  });

  return { date: isoDate, partySize, seatingDurationMinutes: duration, slots: result };
}

export interface Alternative {
  time: string;
  startsAt: string;
  minutesAway: number;
}

/**
 * Nearby times that are genuinely bookable right now, nearest first.
 *
 * Losing a slot is a product moment, not an error page: the 409 carries the
 * answer to "so what do I do instead?" computed from the same fresh data that
 * just rejected the booking.
 */
export async function findAlternatives(
  db: PoolClient | Db,
  layout: RestaurantLayout,
  desiredStart: Date,
  partySize: number,
  options: { windowMinutes: number; limit?: number; now?: Date } = {
    windowMinutes: 120,
  },
): Promise<Alternative[]> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? 4;
  const duration = seatingDurationMinutes(layout.seatingRules, partySize);
  const zone = layout.restaurant.timezone;

  const searchWindow: Interval = {
    start: addMinutes(desiredStart, -options.windowMinutes),
    end: addMinutes(desiredStart, options.windowMinutes + duration),
  };
  const occupancy = await loadOccupancy(db, layout.restaurant.id, searchWindow);

  // Candidate starts come from the real slot grid of the affected day(s), so we
  // never offer a time the restaurant does not actually sell.
  const dates = new Set(
    [searchWindow.start, desiredStart, searchWindow.end].map((d) => localDate(d, zone)),
  );

  const candidates = [...dates]
    .flatMap((date) => slotGrid(layout.restaurant, date))
    .filter((slot) => {
      const delta = Math.abs(slot.startsAt.getTime() - desiredStart.getTime());
      return (
        slot.startsAt > now &&
        delta > 0 &&
        delta <= options.windowMinutes * 60_000
      );
    })
    .sort(
      (a, b) =>
        Math.abs(a.startsAt.getTime() - desiredStart.getTime()) -
        Math.abs(b.startsAt.getTime() - desiredStart.getTime()),
    );

  const alternatives: Alternative[] = [];
  for (const slot of candidates) {
    if (alternatives.length >= limit) break;
    const window: Interval = {
      start: slot.startsAt,
      end: addMinutes(slot.startsAt, duration),
    };
    if (!pickAssignment(layout.groups, partySize, window, occupancy)) continue;
    alternatives.push({
      time: slot.localTime,
      startsAt: slot.startsAt.toISOString(),
      minutesAway: Math.round(
        (slot.startsAt.getTime() - desiredStart.getTime()) / 60_000,
      ),
    });
  }
  return alternatives;
}
