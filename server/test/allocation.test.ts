import { describe, expect, it } from 'vitest';
import {
  buildTableGroups,
  countDisjointOptions,
  isGroupFree,
  overlaps,
  pickAssignment,
  type OccupancyIndex,
} from '../src/domain/allocation.js';
import { seatingDurationMinutes, slotGrid } from '../src/domain/time.js';
import type { Restaurant, RestaurantTable } from '../src/domain/types.js';

/** Pure logic, no database — fast feedback on the rules themselves. */

const table = (id: number, code: string, capacity: number): RestaurantTable => ({
  id,
  code,
  capacity,
  seatsLostWhenCombined: 0,
  section: null,
});

describe('table combinations', () => {
  it('joins adjacent tables and refuses non-adjacent ones', () => {
    const tables = [table(1, 'T1', 2), table(2, 'T2', 2), table(3, 'T3', 2)];
    // T1-T2 adjacent, T3 on its own across the room.
    const groups = buildTableGroups(tables, [[1, 2]], 3);
    const keys = groups.map((g) => g.codes.join('+'));

    expect(keys).toContain('T1+T2');
    expect(keys).not.toContain('T1+T3');
    expect(keys).not.toContain('T2+T3');
  });

  it('only builds connected runs, never a gap-jumping combination', () => {
    // A line: L1-L2-L3. L1+L3 is physically impossible.
    const tables = [table(1, 'L1', 2), table(2, 'L2', 2), table(3, 'L3', 2)];
    const groups = buildTableGroups(
      tables,
      [
        [1, 2],
        [2, 3],
      ],
      3,
    );
    const keys = groups.map((g) => g.codes.join('+'));
    expect(keys).toContain('L1+L2');
    expect(keys).toContain('L2+L3');
    expect(keys).toContain('L1+L2+L3');
    expect(keys).not.toContain('L1+L3');
  });

  it('respects the maximum number of tables per seating', () => {
    const tables = [table(1, 'A', 2), table(2, 'B', 2), table(3, 'C', 2), table(4, 'D', 2)];
    const chain: Array<[number, number]> = [
      [1, 2],
      [2, 3],
      [3, 4],
    ];
    expect(
      buildTableGroups(tables, chain, 2).every((g) => g.tableIds.length <= 2),
    ).toBe(true);
    expect(
      buildTableGroups(tables, chain, 3).some((g) => g.tableIds.length === 3),
    ).toBe(true);
  });

  it('prefers the smallest adequate table, then the fewest tables', () => {
    // A party of 4 should get the real 4-top, not the 6-top and not 2+2.
    const tables = [
      table(1, 'W1', 2),
      table(2, 'W2', 2),
      table(3, 'FOUR', 4),
      table(4, 'SIX', 6),
    ];
    const groups = buildTableGroups(tables, [[1, 2]], 3);
    const chosen = pickAssignment(groups, 4, window(0, 90), new Map());
    expect(chosen?.codes).toEqual(['FOUR']);

    // With the 4-top busy, 2+2 beats burning the 6-top.
    const busy: OccupancyIndex = new Map([[3, [window(0, 90)]]]);
    expect(pickAssignment(groups, 4, window(0, 90), busy)?.codes.sort()).toEqual([
      'W1',
      'W2',
    ]);
  });

  it('does not seat a couple at a six-top while a two-top is free', () => {
    const tables = [table(1, 'SMALL', 2), table(2, 'BIG', 6)];
    const groups = buildTableGroups(tables, [], 2);
    expect(pickAssignment(groups, 2, window(0, 90), new Map())?.codes).toEqual(['SMALL']);
  });

  it('subtracts seats lost when tables are joined', () => {
    const lossy: RestaurantTable[] = [
      { id: 1, code: 'P1', capacity: 4, seatsLostWhenCombined: 1, section: null },
      { id: 2, code: 'P2', capacity: 4, seatsLostWhenCombined: 1, section: null },
    ];
    const groups = buildTableGroups(lossy, [[1, 2]], 2);
    const combined = groups.find((g) => g.tableIds.length === 2)!;
    expect(combined.capacity).toBe(6); // 4 + 4 - 1 - 1
    expect(pickAssignment(groups, 8, window(0, 150), new Map())).toBeNull();
  });
});

describe('window overlap', () => {
  it('treats seatings as half-open so back-to-back bookings fit', () => {
    expect(overlaps(window(0, 90), window(90, 180))).toBe(false);
    expect(overlaps(window(0, 90), window(89, 180))).toBe(true);
    expect(overlaps(window(0, 90), window(-30, 15))).toBe(true);
    // Fully contained.
    expect(overlaps(window(0, 90), window(30, 45))).toBe(true);
  });

  it('marks a group busy if any one of its tables is busy', () => {
    const tables = [table(1, 'C1', 2), table(2, 'C2', 2)];
    const groups = buildTableGroups(tables, [[1, 2]], 2);
    const combo = groups.find((g) => g.tableIds.length === 2)!;
    const busy: OccupancyIndex = new Map([[2, [window(30, 120)]]]);
    expect(isGroupFree(combo, window(0, 90), busy)).toBe(false);
    expect(isGroupFree(combo, window(120, 210), busy)).toBe(true);
  });
});

describe('remaining options', () => {
  it('counts disjoint seatings, not overlapping candidate groups', () => {
    // Four 2-tops in a row: many possible combinations, but only four parties
    // of two can actually sit down at once.
    const tables = [table(1, 'A', 2), table(2, 'B', 2), table(3, 'C', 2), table(4, 'D', 2)];
    const groups = buildTableGroups(
      tables,
      [
        [1, 2],
        [2, 3],
        [3, 4],
      ],
      3,
    );
    expect(countDisjointOptions(groups, 2, window(0, 90), new Map())).toBe(4);
    // Parties of four each need two tables, so only two fit.
    expect(countDisjointOptions(groups, 4, window(0, 120), new Map())).toBe(2);
  });
});

describe('slot grid', () => {
  const restaurant: Restaurant = {
    id: 1,
    slug: 'grid',
    name: 'Grid',
    cuisine: null,
    neighborhood: null,
    timezone: 'Asia/Jerusalem',
    opensAt: '18:00',
    lastSeatingAt: '22:00',
    slotIntervalMinutes: 15,
    maxPartySize: 10,
    maxTablesPerSeating: 3,
  };

  it('runs from opening to the last seating in 15-minute steps', () => {
    const slots = slotGrid(restaurant, '2026-09-10');
    expect(slots[0]!.localTime).toBe('18:00');
    expect(slots[slots.length - 1]!.localTime).toBe('22:00');
    expect(slots).toHaveLength(17);
  });

  it('produces correct absolute instants across a DST boundary', () => {
    // Israel leaves DST on 2026-10-25 at 02:00. Evening slots on either side
    // must stay at the same local wall clock, not drift by an hour.
    const before = slotGrid(restaurant, '2026-10-24');
    const after = slotGrid(restaurant, '2026-10-26');
    expect(before[0]!.localTime).toBe('18:00');
    expect(after[0]!.localTime).toBe('18:00');
    // Same wall clock, one hour further apart in absolute terms than 48h.
    const gap = after[0]!.startsAt.getTime() - before[0]!.startsAt.getTime();
    expect(gap).toBe((48 + 1) * 3_600_000);
  });

  it('applies the seating-duration ladder', () => {
    const rules = [
      { minPartySize: 1, maxPartySize: 2, durationMinutes: 90 },
      { minPartySize: 3, maxPartySize: 4, durationMinutes: 120 },
      { minPartySize: 5, maxPartySize: 30, durationMinutes: 150 },
    ];
    expect(seatingDurationMinutes(rules, 1)).toBe(90);
    expect(seatingDurationMinutes(rules, 2)).toBe(90);
    expect(seatingDurationMinutes(rules, 3)).toBe(120);
    expect(seatingDurationMinutes(rules, 4)).toBe(120);
    expect(seatingDurationMinutes(rules, 5)).toBe(150);
    expect(seatingDurationMinutes(rules, 12)).toBe(150);
    // Falls back to the default ladder when a restaurant has no rules at all.
    expect(seatingDurationMinutes([], 4)).toBe(120);
  });
});

const BASE = new Date('2026-09-10T17:00:00.000Z').getTime();
function window(startMinutes: number, endMinutes: number) {
  return {
    start: new Date(BASE + startMinutes * 60_000),
    end: new Date(BASE + endMinutes * 60_000),
  };
}
