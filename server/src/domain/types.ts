export interface Restaurant {
  id: number;
  slug: string;
  name: string;
  cuisine: string | null;
  neighborhood: string | null;
  timezone: string;
  /** Restaurant-local wall clock, "HH:mm:ss". */
  opensAt: string;
  lastSeatingAt: string;
  slotIntervalMinutes: number;
  maxPartySize: number;
  maxTablesPerSeating: number;
}

export interface RestaurantTable {
  id: number;
  code: string;
  capacity: number;
  seatsLostWhenCombined: number;
  section: string | null;
}

export interface SeatingRule {
  minPartySize: number;
  maxPartySize: number;
  durationMinutes: number;
}

/**
 * A concrete seating option: one table, or a set of tables that are physically
 * adjacent and can be pushed together.
 */
export interface TableGroup {
  tableIds: number[];
  codes: string[];
  /** Seats actually usable once the tables are joined. */
  capacity: number;
}

export interface RestaurantLayout {
  restaurant: Restaurant;
  tables: RestaurantTable[];
  seatingRules: SeatingRule[];
  /** Every legal single table + adjacent combination, precomputed once. */
  groups: TableGroup[];
}

export interface Interval {
  start: Date;
  end: Date;
}

export interface ReservationRecord {
  publicId: string;
  restaurantSlug: string;
  restaurantName: string;
  partySize: number;
  startsAt: string;
  endsAt: string;
  status: 'confirmed' | 'cancelled';
  guestName: string;
  guestPhone: string | null;
  tables: string[];
  seatingDurationMinutes: number;
  createdAt: string;
}
