import type { Interval, RestaurantTable, TableGroup } from './types.js';

/**
 * Safety valve on combination enumeration. A pathological layout (every table
 * adjacent to every other, high max-tables-per-seating) is combinatorial; we
 * would rather cap the search than let one restaurant stall the API.
 * See docs/edge-cases.md.
 */
const MAX_GROUPS = 5_000;

/**
 * Enumerate every seating option: each single table, plus every *connected*
 * set of adjacent tables up to `maxTablesPerSeating`.
 *
 * Connectivity matters — three tables in a row (T1-T2-T3) can be joined, but
 * T1 and T3 alone cannot be pushed together across T2.
 *
 * This is pure and depends only on the layout, so it is computed once per
 * restaurant and reused for every availability query.
 */
export function buildTableGroups(
  tables: RestaurantTable[],
  adjacency: Array<[number, number]>,
  maxTablesPerSeating: number,
): TableGroup[] {
  const byId = new Map(tables.map((t) => [t.id, t]));
  const neighbours = new Map<number, Set<number>>();
  for (const table of tables) neighbours.set(table.id, new Set());
  for (const [a, b] of adjacency) {
    neighbours.get(a)?.add(b);
    neighbours.get(b)?.add(a);
  }

  const seen = new Set<string>();
  const groups: TableGroup[] = [];

  const emit = (ids: number[]): void => {
    const sorted = [...ids].sort((x, y) => x - y);
    const key = sorted.join(',');
    if (seen.has(key)) return;
    seen.add(key);
    const members = sorted.map((id) => byId.get(id)!);
    const rawSeats = members.reduce((sum, t) => sum + t.capacity, 0);
    const lost =
      members.length > 1
        ? members.reduce((sum, t) => sum + t.seatsLostWhenCombined, 0)
        : 0;
    groups.push({
      tableIds: sorted,
      codes: members.map((t) => t.code),
      capacity: Math.max(rawSeats - lost, 0),
    });
  };

  // Breadth-first growth of connected subsets, deduplicated by member set.
  let frontier: number[][] = tables.map((t) => [t.id]);
  for (const ids of frontier) emit(ids);

  for (let size = 2; size <= maxTablesPerSeating; size += 1) {
    const next: number[][] = [];
    for (const subset of frontier) {
      for (const id of subset) {
        for (const neighbour of neighbours.get(id) ?? []) {
          if (subset.includes(neighbour)) continue;
          const grown = [...subset, neighbour].sort((x, y) => x - y);
          const key = grown.join(',');
          if (seen.has(key)) continue;
          emit(grown);
          next.push(grown);
          if (groups.length >= MAX_GROUPS) return sortGroups(groups);
        }
      }
    }
    frontier = next;
    if (frontier.length === 0) break;
  }

  return sortGroups(groups);
}

/**
 * Preference order, applied once at build time so every request inherits it:
 *   1. fewest wasted seats  — do not burn a 6-top on a couple
 *   2. fewest tables        — a real 4-top beats 2+2 when both fit
 *   3. stable by table id   — deterministic assignments make hosts' lives sane
 */
function sortGroups(groups: TableGroup[]): TableGroup[] {
  return groups.sort(
    (a, b) =>
      a.capacity - b.capacity ||
      a.tableIds.length - b.tableIds.length ||
      a.tableIds[0]! - b.tableIds[0]!,
  );
}

/** Groups that can physically seat this party, best-fit first. */
export function candidatesForParty(groups: TableGroup[], partySize: number): TableGroup[] {
  return groups.filter((group) => group.capacity >= partySize);
}

export function overlaps(a: Interval, b: Interval): boolean {
  // Half-open: a 20:00–21:30 seating leaves 21:30 free.
  return a.start < b.end && b.start < a.end;
}

/** Index of busy intervals per table, for in-memory availability sweeps. */
export type OccupancyIndex = Map<number, Interval[]>;

export function isGroupFree(
  group: TableGroup,
  window: Interval,
  occupancy: OccupancyIndex,
): boolean {
  for (const tableId of group.tableIds) {
    const busy = occupancy.get(tableId);
    if (!busy) continue;
    for (const interval of busy) {
      if (overlaps(interval, window)) return false;
    }
  }
  return true;
}

/** The assignment we would make right now, or null if the room is full. */
export function pickAssignment(
  groups: TableGroup[],
  partySize: number,
  window: Interval,
  occupancy: OccupancyIndex,
): TableGroup | null {
  for (const group of candidatesForParty(groups, partySize)) {
    if (isGroupFree(group, window, occupancy)) return group;
  }
  return null;
}

/**
 * How many more parties of this size could still be seated in this window.
 *
 * Greedy over the same preference order the booker uses, taking disjoint
 * groups. It powers the "last table left" signal in the UI; it is an honest
 * lower bound, not an optimum (optimal packing is deliberately out of scope —
 * see docs/edge-cases.md).
 */
export function countDisjointOptions(
  groups: TableGroup[],
  partySize: number,
  window: Interval,
  occupancy: OccupancyIndex,
): number {
  const taken = new Set<number>();
  let count = 0;
  for (const group of candidatesForParty(groups, partySize)) {
    if (group.tableIds.some((id) => taken.has(id))) continue;
    if (!isGroupFree(group, window, occupancy)) continue;
    for (const id of group.tableIds) taken.add(id);
    count += 1;
  }
  return count;
}
