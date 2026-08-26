import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../db/pool.js';
import { ApiError, PG, badRequest, isPgError, pgConstraint } from '../lib/errors.js';
import { allocateSeating, emitOutbox } from './booking.js';
import { getLayout } from './restaurants.js';
import { addMinutes, localTime, seatingDurationMinutes, slotGrid, tstzrange } from './time.js';
import type { Interval, RestaurantLayout } from './types.js';

export interface JoinWaitlistInput {
  restaurantSlug: string;
  partySize: number;
  /** The earliest time the diner would accept. */
  windowStart: Date;
  /** The latest *start* time the diner would accept. */
  windowEnd: Date;
  dinerKey: string;
  guestName: string;
  guestPhone?: string | null;
}

export interface WaitlistEntryView {
  publicId: string;
  restaurantSlug: string;
  restaurantName: string;
  partySize: number;
  windowStart: string;
  windowEnd: string;
  windowLabel: string;
  status: 'waiting' | 'promoted' | 'cancelled' | 'expired';
  position: number | null;
  promotedReservationId: string | null;
  createdAt: string;
}

export async function joinWaitlist(input: JoinWaitlistInput): Promise<WaitlistEntryView> {
  const layout = await getLayout(input.restaurantSlug);
  if (input.windowEnd <= input.windowStart) {
    throw badRequest('The waitlist window must end after it starts.', 'INVALID_WINDOW');
  }
  if (input.partySize > layout.restaurant.maxPartySize) {
    throw badRequest('Party too large for this restaurant.', 'PARTY_TOO_LARGE');
  }

  const { rows } = await pool.query<{ public_id: string; created_at: Date }>(
    `INSERT INTO waitlist_entries
       (restaurant_id, party_size, window_start, window_end, diner_key, guest_name, guest_phone)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING public_id, created_at`,
    [
      layout.restaurant.id,
      input.partySize,
      input.windowStart.toISOString(),
      input.windowEnd.toISOString(),
      input.dinerKey,
      input.guestName,
      input.guestPhone ?? null,
    ],
  );
  const row = rows[0]!;
  return getWaitlistEntry(row.public_id);
}

export async function getWaitlistEntry(publicId: string): Promise<WaitlistEntryView> {
  const { rows } = await pool.query<{
    public_id: string;
    slug: string;
    name: string;
    timezone: string;
    party_size: number;
    window_start: Date;
    window_end: Date;
    status: WaitlistEntryView['status'];
    created_at: Date;
    reservation_public_id: string | null;
    position: number | null;
  }>(
    `SELECT w.public_id, r.slug, r.name, r.timezone, w.party_size,
            w.window_start, w.window_end, w.status, w.created_at,
            res.public_id AS reservation_public_id,
            CASE WHEN w.status = 'waiting' THEN (
              SELECT count(*) + 1
                FROM waitlist_entries earlier
               WHERE earlier.restaurant_id = w.restaurant_id
                 AND earlier.status = 'waiting'
                 AND earlier.created_at < w.created_at
                 -- only people competing for an overlapping window are ahead
                 AND earlier.window_start < w.window_end
                 AND earlier.window_end > w.window_start
            ) END::int AS position
       FROM waitlist_entries w
       JOIN restaurants r ON r.id = w.restaurant_id
       LEFT JOIN reservations res ON res.id = w.promoted_reservation_id
      WHERE w.public_id = $1`,
    [publicId],
  );
  const row = rows[0];
  if (!row) throw new ApiError(404, 'WAITLIST_ENTRY_NOT_FOUND', 'Waitlist entry not found.');
  return {
    publicId: row.public_id,
    restaurantSlug: row.slug,
    restaurantName: row.name,
    partySize: row.party_size,
    windowStart: row.window_start.toISOString(),
    windowEnd: row.window_end.toISOString(),
    windowLabel: `${localTime(row.window_start, row.timezone)}–${localTime(row.window_end, row.timezone)}`,
    status: row.status,
    position: row.position ?? null,
    promotedReservationId: row.reservation_public_id,
    createdAt: row.created_at.toISOString(),
  };
}

export async function leaveWaitlist(publicId: string, dinerKey: string): Promise<void> {
  const { rowCount } = await pool.query(
    `UPDATE waitlist_entries
        SET status = 'cancelled', cancelled_at = now()
      WHERE public_id = $1 AND diner_key = $2 AND status = 'waiting'`,
    [publicId, dinerKey],
  );
  if (rowCount === 0) {
    throw new ApiError(404, 'WAITLIST_ENTRY_NOT_FOUND', 'Nothing to leave.');
  }
}

export interface PromotionResult {
  waitlistPublicId: string;
  reservationPublicId: string;
  guestName: string;
  partySize: number;
  startsAt: string;
  time: string;
  tables: string[];
}

/**
 * Give a freed window to the first person in line — without a race between two
 * waiting diners.
 *
 * Race-freedom comes from two independent mechanisms:
 *
 *  1. `FOR UPDATE SKIP LOCKED` on the waitlist rows. Two cancellations landing
 *     at the same instant (or two workers, or two API instances) can never
 *     claim the same entry: the second one skips the locked row instead of
 *     blocking on it and then promoting it a second time.
 *  2. The promotion writes its seating through `allocateSeating`, so the
 *     exclusion constraint still arbitrates the tables. A promotion cannot
 *     overbook a table even if the freed window was refilled by a diner
 *     microseconds earlier.
 *
 * Called inline after a cancellation here; in production this is the body of a
 * queue worker draining `reservation.cancelled` outbox events. The mechanism is
 * identical either way — which is the point of putting it behind one function.
 */
export async function promoteFromWaitlist(
  restaurantId: number,
  freed: Interval,
  options: { now?: Date; limit?: number } = {},
): Promise<PromotionResult | null> {
  const now = options.now ?? new Date();
  const candidateLimit = options.limit ?? 10;

  return withTransaction(async (client) => {
    const { rows: restaurantRows } = await client.query<{ slug: string }>(
      'SELECT slug FROM restaurants WHERE id = $1',
      [restaurantId],
    );
    const slug = restaurantRows[0]?.slug;
    if (!slug) return null;
    const layout = await getLayout(slug, client);

    const { rows: entries } = await client.query<{
      id: number;
      public_id: string;
      party_size: number;
      window_start: Date;
      window_end: Date;
      diner_key: string;
      guest_name: string;
      guest_phone: string | null;
    }>(
      `SELECT id, public_id, party_size, window_start, window_end,
              diner_key, guest_name, guest_phone
         FROM waitlist_entries
        WHERE restaurant_id = $1
          AND status = 'waiting'
          -- only people who would actually accept the freed time
          AND window_start < $3
          AND window_end   > $2
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT $4`,
      [
        restaurantId,
        freed.start.toISOString(),
        freed.end.toISOString(),
        candidateLimit,
      ],
    );

    for (const entry of entries) {
      const seated = await trySeatWaitlistEntry(client, layout, entry, freed, now);
      if (seated) return seated;
      // This entry cannot use the freed window (wrong party size for the tables
      // that opened up, or they already hold an overlapping booking). Move to
      // the next person rather than leaving the table empty.
    }
    return null;
  });
}

async function trySeatWaitlistEntry(
  client: PoolClient,
  layout: RestaurantLayout,
  entry: {
    id: number;
    public_id: string;
    party_size: number;
    window_start: Date;
    window_end: Date;
    diner_key: string;
    guest_name: string;
    guest_phone: string | null;
  },
  freed: Interval,
  now: Date,
): Promise<PromotionResult | null> {
  const duration = seatingDurationMinutes(layout.seatingRules, entry.party_size);

  // Prefer the freed slot itself, then other times inside the diner's window —
  // a cancellation can shake loose more than the one exact start time.
  const dates = new Set([
    isoDateIn(entry.window_start, layout.restaurant.timezone),
    isoDateIn(entry.window_end, layout.restaurant.timezone),
  ]);
  const candidateStarts = [...dates]
    .flatMap((date) => slotGrid(layout.restaurant, date))
    .filter(
      (slot) =>
        slot.startsAt >= entry.window_start &&
        slot.startsAt <= entry.window_end &&
        slot.startsAt > now,
    )
    .sort(
      (a, b) =>
        Math.abs(a.startsAt.getTime() - freed.start.getTime()) -
        Math.abs(b.startsAt.getTime() - freed.start.getTime()),
    );

  for (const slot of candidateStarts) {
    const window: Interval = {
      start: slot.startsAt,
      end: addMinutes(slot.startsAt, duration),
    };

    await client.query('SAVEPOINT promote');
    try {
      const inserted = await client.query<{ id: number; public_id: string }>(
        `INSERT INTO reservations
           (restaurant_id, party_size, starts_at, ends_at, diner_key, guest_name, guest_phone, origin)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'waitlist_promotion')
         RETURNING id, public_id`,
        [
          layout.restaurant.id,
          entry.party_size,
          window.start.toISOString(),
          window.end.toISOString(),
          entry.diner_key,
          entry.guest_name,
          entry.guest_phone,
        ],
      );
      const reservation = inserted.rows[0]!;

      await client.query(
        `INSERT INTO diner_reservation_windows (reservation_id, diner_key, during)
         VALUES ($1, $2, $3::tstzrange)`,
        [reservation.id, entry.diner_key, tstzrange(window.start, window.end)],
      );

      const group = await allocateSeating(client, {
        layout,
        partySize: entry.party_size,
        window,
        reservationId: reservation.id,
      });
      if (!group) {
        await client.query('ROLLBACK TO SAVEPOINT promote');
        continue;
      }

      await client.query(
        `UPDATE waitlist_entries
            SET status = 'promoted', promoted_at = now(), promoted_reservation_id = $2
          WHERE id = $1`,
        [entry.id, reservation.id],
      );
      await emitOutbox(client, layout.restaurant.id, 'waitlist.promoted', {
        waitlistEntryId: entry.public_id,
        reservationId: reservation.public_id,
        startsAt: window.start.toISOString(),
      });
      await client.query('RELEASE SAVEPOINT promote');

      return {
        waitlistPublicId: entry.public_id,
        reservationPublicId: reservation.public_id,
        guestName: entry.guest_name,
        partySize: entry.party_size,
        startsAt: window.start.toISOString(),
        time: localTime(window.start, layout.restaurant.timezone),
        tables: group.codes,
      };
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT promote');
      // The diner already holds an overlapping reservation — they do not need
      // this one. Skip the entry entirely rather than trying other slots.
      //
      // Match on the constraint by name, not on the SQLSTATE alone. Today
      // `allocateSeating` handles its own table-overlap 23P01s internally, so
      // any 23P01 surfacing here can only be the diner-window one — but that is
      // an invariant of a different module, and inferring it silently would
      // turn a future table conflict into a skipped waitlist entry (a diner
      // quietly losing their place in line) instead of a loud error.
      if (
        isPgError(error, PG.EXCLUSION_VIOLATION) &&
        pgConstraint(error) === 'diner_reservation_windows_no_overlap'
      ) {
        return null;
      }
      throw error;
    }
  }
  return null;
}

function isoDateIn(instant: Date, zone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
}
