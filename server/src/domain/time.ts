import { DateTime } from 'luxon';
import type { Restaurant, SeatingRule } from './types.js';

/**
 * Seating duration is a per-restaurant policy row, not a constant.
 * Falls back to the assignment's default ladder if a restaurant has no rules.
 */
export function seatingDurationMinutes(rules: SeatingRule[], partySize: number): number {
  const rule = rules.find(
    (r) => partySize >= r.minPartySize && partySize <= r.maxPartySize,
  );
  if (rule) return rule.durationMinutes;
  if (partySize <= 2) return 90;
  if (partySize <= 4) return 120;
  return 150;
}

function minutesOfDay(wallClock: string): number {
  const [h = '0', m = '0'] = wallClock.split(':');
  return Number(h) * 60 + Number(m);
}

export interface Slot {
  /** Restaurant-local "HH:mm" — what the diner sees. */
  localTime: string;
  /** The same instant, absolute. Everything downstream uses this. */
  startsAt: Date;
}

/**
 * The bookable start times for one service day, in the restaurant's own
 * calendar and timezone.
 *
 * Slot times are built from wall clock + zone rather than by adding
 * milliseconds, so a DST transition shifts the grid the way a human expects.
 * A wall-clock time that does not exist on that date (spring-forward gap) is
 * dropped rather than silently rounded into a different hour.
 */
export function slotGrid(restaurant: Restaurant, isoDate: string): Slot[] {
  const zone = restaurant.timezone;
  const day = DateTime.fromISO(isoDate, { zone });
  if (!day.isValid) throw new Error(`invalid date: ${isoDate}`);

  const first = minutesOfDay(restaurant.opensAt);
  const last = minutesOfDay(restaurant.lastSeatingAt);
  const step = restaurant.slotIntervalMinutes;

  const slots: Slot[] = [];
  for (let minute = first; minute <= last; minute += step) {
    const local = day.startOf('day').set({
      hour: Math.floor(minute / 60),
      minute: minute % 60,
      second: 0,
      millisecond: 0,
    });
    // Luxon pushes a nonexistent local time forward into the following hour.
    // That is a slot the restaurant does not actually have — skip it.
    if (!local.isValid) continue;
    if (local.hour * 60 + local.minute !== minute) continue;
    slots.push({
      localTime: local.toFormat('HH:mm'),
      startsAt: local.toJSDate(),
    });
  }
  return slots;
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

/** The restaurant-local calendar date an instant belongs to. */
export function localDate(instant: Date, timezone: string): string {
  return DateTime.fromJSDate(instant).setZone(timezone).toISODate()!;
}

export function localTime(instant: Date, timezone: string): string {
  return DateTime.fromJSDate(instant).setZone(timezone).toFormat('HH:mm');
}

/** Postgres tstzrange literal for a half-open seating window. */
export function tstzrange(start: Date, end: Date): string {
  return `[${start.toISOString()},${end.toISOString()})`;
}
