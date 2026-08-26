import { pool } from '../db/pool.js';
import { ApiError } from '../lib/errors.js';
import { localTime } from './time.js';

export interface ReservationView {
  publicId: string;
  restaurantSlug: string;
  restaurantName: string;
  partySize: number;
  startsAt: string;
  endsAt: string;
  date: string;
  time: string;
  status: 'confirmed' | 'cancelled';
  origin: 'diner' | 'waitlist_promotion' | 'host_walk_in';
  guestName: string;
  guestPhone: string | null;
  tables: string[];
  seatingDurationMinutes: number;
  createdAt: string;
}

const SELECT_RESERVATION = `
  SELECT res.public_id, res.party_size, res.starts_at, res.ends_at, res.status,
         res.origin, res.guest_name, res.guest_phone, res.created_at,
         r.slug, r.name, r.timezone,
         coalesce(
           (SELECT array_agg(t.code ORDER BY t.code)
              FROM table_occupations o
              JOIN restaurant_tables t ON t.id = o.table_id
             WHERE o.reservation_id = res.id),
           '{}'
         ) AS tables
    FROM reservations res
    JOIN restaurants r ON r.id = res.restaurant_id
`;

interface Row {
  public_id: string;
  party_size: number;
  starts_at: Date;
  ends_at: Date;
  status: ReservationView['status'];
  origin: ReservationView['origin'];
  guest_name: string;
  guest_phone: string | null;
  created_at: Date;
  slug: string;
  name: string;
  timezone: string;
  tables: string[];
}

function toView(row: Row): ReservationView {
  return {
    publicId: row.public_id,
    restaurantSlug: row.slug,
    restaurantName: row.name,
    partySize: row.party_size,
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at.toISOString(),
    date: new Intl.DateTimeFormat('en-CA', {
      timeZone: row.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(row.starts_at),
    time: localTime(row.starts_at, row.timezone),
    status: row.status,
    origin: row.origin,
    guestName: row.guest_name,
    guestPhone: row.guest_phone,
    tables: row.tables,
    seatingDurationMinutes: Math.round(
      (row.ends_at.getTime() - row.starts_at.getTime()) / 60_000,
    ),
    createdAt: row.created_at.toISOString(),
  };
}

export async function getReservation(publicId: string): Promise<ReservationView> {
  const { rows } = await pool.query<Row>(`${SELECT_RESERVATION} WHERE res.public_id = $1`, [
    publicId,
  ]);
  const row = rows[0];
  if (!row) throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'Reservation not found.');
  return toView(row);
}

/**
 * Everything this diner key holds — including waitlist promotions they have not
 * looked at yet, which is how the UI surfaces "you got a table".
 */
export async function listReservationsForDiner(
  dinerKey: string,
): Promise<ReservationView[]> {
  const { rows } = await pool.query<Row>(
    `${SELECT_RESERVATION} WHERE res.diner_key = $1 ORDER BY res.starts_at DESC LIMIT 50`,
    [dinerKey],
  );
  return rows.map(toView);
}
