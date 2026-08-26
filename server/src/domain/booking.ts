import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withTransaction } from '../db/pool.js';
import { config } from '../config.js';
import { ApiError, PG, badRequest, conflict, isPgError } from '../lib/errors.js';
import { findAlternatives, loadOccupancy } from './availability.js';
import { pickAssignment } from './allocation.js';
import { getLayout } from './restaurants.js';
import { addMinutes, localTime, seatingDurationMinutes, slotGrid, tstzrange } from './time.js';
import type { Interval, RestaurantLayout, TableGroup } from './types.js';

/**
 * Counters for the one thing worth measuring here: how often the database
 * actually had to arbitrate a race. In production these are the Prometheus
 * gauges that tell you contention is rising before diners start complaining
 * (docs/edge-cases.md §3). In tests they prove the race was real and not an
 * artefact of requests queueing politely in Node.
 */
export const bookingMetrics = {
  attempts: 0,
  exclusionConflicts: 0,
  soldOut: 0,
  idempotentReplays: 0,
  reset() {
    this.attempts = 0;
    this.exclusionConflicts = 0;
    this.soldOut = 0;
    this.idempotentReplays = 0;
  },
};

export interface ApiResponse<T = unknown> {
  status: number;
  body: T;
  /** True when this is a replay of a previously stored response. */
  replayed: boolean;
}

export interface CreateReservationInput {
  restaurantSlug: string;
  partySize: number;
  startsAt: Date;
  dinerKey: string;
  guestName: string;
  guestPhone?: string | null;
  notes?: string | null;
  idempotencyKey: string;
  now?: Date;
}

// ---------------------------------------------------------------------------
// Allocation primitive — shared by diner bookings, waitlist promotions and
// (in the full product) host walk-ins. Every seating in the system is created
// through this function, which is why the no-overlap guarantee holds globally.
// ---------------------------------------------------------------------------

/**
 * Namespace for `pg_advisory_xact_lock(namespace, restaurant_id)`.
 *
 * WHY A LOCK WHEN THE EXCLUSION CONSTRAINT ALREADY GUARANTEES CORRECTNESS:
 *
 * It does not guarantee *liveness*. Under real contention (30+ simultaneous
 * bookings for one room) transactions insert occupation rows, block on each
 * other's pending rows, and — because different transactions reach different
 * tables in different orders — form wait cycles. PostgreSQL breaks those cycles
 * by aborting a transaction with `deadlock detected`, after a one-second
 * detection delay. Measured here before the fix: ~18 of 40 bookings failed with
 * 500s and the batch took 15 seconds. Diners lose bookings at exactly the
 * moment the restaurant is most valuable.
 *
 * The advisory lock removes the cycle by giving every seating write for one
 * restaurant a single, well-defined order. It is held for the duration of one
 * short transaction, and only against other writers for the SAME restaurant:
 * different restaurants never contend, and availability reads never take it.
 *
 * Throughput cost, honestly: bookings for one restaurant are now serial. A
 * booking transaction is ~5-15 ms, so one restaurant sustains roughly 70-200
 * confirmed bookings per second. A restaurant with 30 tables sells on the order
 * of 100 seatings in an entire evening — three orders of magnitude of headroom
 * (docs/architecture.md §0).
 *
 * Crucially this is an optimisation, not the safety mechanism. If this line
 * were deleted, double-booking would still be impossible — the exclusion
 * constraint is what makes it impossible, and test/constraint.test.ts proves
 * that directly, with the lock out of the picture.
 */
const ALLOCATION_LOCK_NAMESPACE = 7027;

export interface AllocationRequest {
  layout: RestaurantLayout;
  partySize: number;
  window: Interval;
  reservationId: number;
}

/**
 * Try to seat a party inside an already-open transaction.
 *
 * Reads current occupancy, picks the best-fit free group, and writes one
 * occupation row per physical table. If a rival transaction commits an
 * overlapping seating in the gap between our read and our write, PostgreSQL's
 * exclusion constraint rejects the insert (23P01) — we roll back to a savepoint
 * and try again with freshly read occupancy. Bounded attempts; on exhaustion the
 * caller reports "no longer available", which is the truth.
 *
 * Returns the assigned group, or null if the room is genuinely full.
 */
export async function allocateSeating(
  client: PoolClient,
  request: AllocationRequest,
): Promise<TableGroup | null> {
  const { layout, partySize, window, reservationId } = request;

  // Serialise seating writes per restaurant, for the length of this
  // transaction only (~5-15 ms). See the note on ALLOCATION_LOCK_NAMESPACE.
  await client.query('SELECT pg_advisory_xact_lock($1, $2)', [
    ALLOCATION_LOCK_NAMESPACE,
    layout.restaurant.id,
  ]);

  for (let attempt = 1; attempt <= config.bookingMaxAttempts; attempt += 1) {
    // Re-read on every attempt: under READ COMMITTED each statement sees a new
    // snapshot, so a retry sees the rival booking that just beat us.
    const occupancy = await loadOccupancy(client, layout.restaurant.id, window);
    const group = pickAssignment(layout.groups, partySize, window, occupancy);
    if (!group) return null;

    await client.query('SAVEPOINT seating_attempt');
    try {
      await client.query(
        `INSERT INTO table_occupations (restaurant_id, table_id, reservation_id, during)
         SELECT $1, unnest($2::bigint[]), $3, $4::tstzrange`,
        [
          layout.restaurant.id,
          group.tableIds,
          reservationId,
          tstzrange(window.start, window.end),
        ],
      );
      await client.query('RELEASE SAVEPOINT seating_attempt');
      return group;
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT seating_attempt');
      // 23P01: a rival committed this exact group first.
      // 40P01: two transactions waited on each other's pending occupation rows
      //        in opposite orders. The advisory lock above should make this
      //        unreachable; it is handled anyway, because "unreachable" is a
      //        claim about today's code and this is a correctness path.
      const raced =
        isPgError(error, PG.EXCLUSION_VIOLATION) || isPgError(error, PG.DEADLOCK_DETECTED);
      if (!raced) throw error;
      bookingMetrics.exclusionConflicts += 1;
      // Loop: re-read fresh occupancy, pick the next best free group.
    }
  }
  // Attempts exhausted under heavy contention. Indistinguishable from "full"
  // as far as the diner is concerned, and handled the same way.
  return null;
}

// ---------------------------------------------------------------------------
// Reservation creation
// ---------------------------------------------------------------------------

export async function createReservation(
  input: CreateReservationInput,
): Promise<ApiResponse> {
  const layout = await getLayout(input.restaurantSlug);
  const now = input.now ?? new Date();

  validateBookingRequest(layout, input, now);

  const duration = seatingDurationMinutes(layout.seatingRules, input.partySize);
  const window: Interval = {
    start: input.startsAt,
    end: addMinutes(input.startsAt, duration),
  };
  const fingerprint = fingerprintOf(input);

  bookingMetrics.attempts += 1;
  return withTransaction(async (client) => {
    // Under contention, competing bookings wait on each other's uncommitted
    // occupation rows. Bound that wait so a pile-up degrades into a clean
    // "try again" rather than tying up connections at peak.
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '10s'");

    // --- 1. Claim the idempotency key ------------------------------------
    // Written inside the booking transaction, so there is no window between
    // "check if we've seen this key" and "write the reservation". A concurrent
    // retry blocks on this insert until we commit, then replays our response.
    const claim = await client.query(
      `INSERT INTO idempotency_keys (diner_key, idempotency_key, request_fingerprint)
       VALUES ($1, $2, $3)
       ON CONFLICT (diner_key, idempotency_key) DO NOTHING
       RETURNING idempotency_key`,
      [input.dinerKey, input.idempotencyKey, fingerprint],
    );

    if (claim.rowCount === 0) {
      const replay = await replayStoredResponse(client, input, fingerprint, now);
      if (replay) {
        bookingMetrics.idempotentReplays += 1;
        return replay;
      }
    }

    await client.query('SAVEPOINT booking');

    // --- 2. The reservation itself ---------------------------------------
    const inserted = await client.query<{ id: number; public_id: string; created_at: Date }>(
      `INSERT INTO reservations
         (restaurant_id, party_size, starts_at, ends_at, diner_key, guest_name, guest_phone, notes, origin)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'diner')
       RETURNING id, public_id, created_at`,
      [
        layout.restaurant.id,
        input.partySize,
        window.start.toISOString(),
        window.end.toISOString(),
        input.dinerKey,
        input.guestName,
        input.guestPhone ?? null,
        input.notes ?? null,
      ],
    );
    const reservation = inserted.rows[0]!;

    // --- 3. One live booking per diner per overlapping window -------------
    // Catches the "two browser tabs, two idempotency keys" double-submit that
    // idempotency alone cannot see (architecture doc §3, F3).
    try {
      await client.query(
        `INSERT INTO diner_reservation_windows (reservation_id, diner_key, during)
         VALUES ($1, $2, $3::tstzrange)`,
        [reservation.id, input.dinerKey, tstzrange(window.start, window.end)],
      );
    } catch (error) {
      if (isPgError(error, PG.EXCLUSION_VIOLATION)) {
        throw conflict(
          'You already have a booking that overlaps this time.',
          'DUPLICATE_RESERVATION',
        );
      }
      throw error;
    }

    // --- 4. Allocate real tables -----------------------------------------
    const group = await allocateSeating(client, {
      layout,
      partySize: input.partySize,
      window,
      reservationId: reservation.id,
    });

    if (!group) {
      // Undo the reservation, keep the idempotency claim: a network-level retry
      // of this exact request should get this exact answer, not a second shot.
      await client.query('ROLLBACK TO SAVEPOINT booking');
      const alternatives = await findAlternatives(
        client,
        layout,
        window.start,
        input.partySize,
        { windowMinutes: config.alternativeWindowMinutes, limit: 4, now },
      );
      const body = {
        error: {
          code: 'SLOT_UNAVAILABLE',
          message: `${localTime(window.start, layout.restaurant.timezone)} was taken while you were booking.`,
          requestedTime: localTime(window.start, layout.restaurant.timezone),
          alternatives,
          waitlistAvailable: true,
        },
      };
      bookingMetrics.soldOut += 1;
      await storeResponse(client, input, 409, body, null);
      return { status: 409, body, replayed: false };
    }

    // --- 5. Fan-out seam --------------------------------------------------
    // Same transaction as the state change: the event cannot be lost, and it
    // cannot describe something that did not happen.
    await emitOutbox(client, layout.restaurant.id, 'reservation.created', {
      reservationId: reservation.public_id,
      partySize: input.partySize,
      startsAt: window.start.toISOString(),
      endsAt: window.end.toISOString(),
      tables: group.codes,
    });

    const body = {
      reservation: {
        publicId: reservation.public_id,
        restaurantSlug: layout.restaurant.slug,
        restaurantName: layout.restaurant.name,
        partySize: input.partySize,
        startsAt: window.start.toISOString(),
        endsAt: window.end.toISOString(),
        time: localTime(window.start, layout.restaurant.timezone),
        status: 'confirmed' as const,
        guestName: input.guestName,
        guestPhone: input.guestPhone ?? null,
        tables: group.codes,
        seatingDurationMinutes: duration,
        createdAt: reservation.created_at.toISOString(),
      },
    };
    await storeResponse(client, input, 201, body, reservation.id);
    return { status: 201, body, replayed: false };
  });
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

export interface CancelResult {
  publicId: string;
  status: 'cancelled';
  alreadyCancelled: boolean;
  restaurantId: number;
  freed: Interval;
  partySize: number;
}

export async function cancelReservation(
  publicId: string,
  dinerKey: string,
): Promise<CancelResult> {
  return withTransaction(async (client) => {
    // FOR UPDATE: a double-tap on "cancel" serialises here instead of racing
    // the occupation delete.
    const { rows } = await client.query<{
      id: number;
      restaurant_id: number;
      diner_key: string;
      status: 'confirmed' | 'cancelled';
      starts_at: Date;
      ends_at: Date;
      party_size: number;
    }>(
      `SELECT id, restaurant_id, diner_key, status, starts_at, ends_at, party_size
         FROM reservations WHERE public_id = $1 FOR UPDATE`,
      [publicId],
    );
    const reservation = rows[0];
    if (!reservation) {
      throw new ApiError(404, 'RESERVATION_NOT_FOUND', 'Reservation not found.');
    }
    if (reservation.diner_key !== dinerKey) {
      // No auth in this slice; the diner key is the bearer of the booking.
      throw new ApiError(403, 'NOT_YOUR_RESERVATION', 'This reservation belongs to someone else.');
    }

    const freed = { start: reservation.starts_at, end: reservation.ends_at };

    if (reservation.status === 'cancelled') {
      // Cancelling twice is a no-op, not an error: the diner's intent is
      // already satisfied and a retry must not fail.
      return {
        publicId,
        status: 'cancelled' as const,
        alreadyCancelled: true,
        restaurantId: reservation.restaurant_id,
        freed,
        partySize: reservation.party_size,
      };
    }

    await client.query(
      `UPDATE reservations SET status = 'cancelled', cancelled_at = now() WHERE id = $1`,
      [reservation.id],
    );
    // Deleting the occupation rows is what actually frees the table: the
    // exclusion constraint now permits someone else to take the window.
    await client.query('DELETE FROM table_occupations WHERE reservation_id = $1', [
      reservation.id,
    ]);
    await client.query('DELETE FROM diner_reservation_windows WHERE reservation_id = $1', [
      reservation.id,
    ]);
    await emitOutbox(client, reservation.restaurant_id, 'reservation.cancelled', {
      reservationId: publicId,
      startsAt: freed.start.toISOString(),
      endsAt: freed.end.toISOString(),
    });

    return {
      publicId,
      status: 'cancelled' as const,
      alreadyCancelled: false,
      restaurantId: reservation.restaurant_id,
      freed,
      partySize: reservation.party_size,
    };
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function validateBookingRequest(
  layout: RestaurantLayout,
  input: CreateReservationInput,
  now: Date,
): void {
  const { restaurant } = layout;

  if (input.partySize > restaurant.maxPartySize) {
    throw badRequest(
      `${restaurant.name} seats parties up to ${restaurant.maxPartySize}. For larger groups, call the restaurant.`,
      'PARTY_TOO_LARGE',
      { maxPartySize: restaurant.maxPartySize },
    );
  }
  const largestGroup = layout.groups.reduce((max, g) => Math.max(max, g.capacity), 0);
  if (input.partySize > largestGroup) {
    throw badRequest(
      `No table or combination at ${restaurant.name} seats ${input.partySize}.`,
      'PARTY_TOO_LARGE',
      { maxPartySize: largestGroup },
    );
  }
  if (input.startsAt.getTime() <= now.getTime()) {
    throw badRequest('That time has already passed.', 'SLOT_IN_THE_PAST');
  }

  // Cancellation is free, so an unbounded horizon lets one script hold every
  // table on every peak night forever at no cost. The UI only offers 14 days;
  // this is the same rule where it can actually be enforced.
  const horizonMs = config.maxAdvanceDays * 24 * 60 * 60 * 1000;
  if (input.startsAt.getTime() - now.getTime() > horizonMs) {
    throw badRequest(
      `${restaurant.name} takes reservations up to ${config.maxAdvanceDays} days ahead.`,
      'BEYOND_BOOKING_HORIZON',
      { maxAdvanceDays: config.maxAdvanceDays },
    );
  }

  // Only sell times the restaurant actually offers. Without this check a client
  // could book 20:07, quietly fragmenting the grid for everybody else.
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: restaurant.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(input.startsAt);
  const onGrid = slotGrid(restaurant, date).some(
    (slot) => slot.startsAt.getTime() === input.startsAt.getTime(),
  );
  if (!onGrid) {
    throw badRequest(
      `${restaurant.name} does not seat at that time.`,
      'SLOT_NOT_OFFERED',
    );
  }
}

function fingerprintOf(input: CreateReservationInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.restaurantSlug,
        input.partySize,
        input.startsAt.toISOString(),
        input.guestName,
        input.guestPhone ?? null,
        input.notes ?? null,
      ]),
    )
    .digest('hex');
}

async function replayStoredResponse(
  client: PoolClient,
  input: CreateReservationInput,
  fingerprint: string,
  now: Date,
): Promise<ApiResponse | null> {
  const { rows } = await client.query<{
    request_fingerprint: string;
    response_status: number | null;
    response_body: unknown;
    created_at: Date;
  }>(
    `SELECT request_fingerprint, response_status, response_body, created_at
       FROM idempotency_keys
      WHERE diner_key = $1 AND idempotency_key = $2`,
    [input.dinerKey, input.idempotencyKey],
  );
  const stored = rows[0];
  if (!stored) return null;

  const ageHours = (now.getTime() - stored.created_at.getTime()) / 3_600_000;
  if (ageHours > config.idempotencyRetentionHours) {
    // Beyond retention we cannot prove what the original answer was, so we
    // fail safe rather than risk creating a duplicate booking.
    throw new ApiError(
      422,
      'IDEMPOTENCY_KEY_EXPIRED',
      'This request is too old to retry. Start a new booking.',
    );
  }
  if (stored.request_fingerprint !== fingerprint) {
    throw new ApiError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'This idempotency key was already used for a different request.',
    );
  }
  if (stored.response_status === null) {
    // Only reachable if a prior attempt committed the claim without a response,
    // which our own code path cannot do. Treated as retryable.
    throw conflict('This booking is still being processed.', 'REQUEST_IN_PROGRESS');
  }
  return {
    status: stored.response_status,
    body: stored.response_body,
    replayed: true,
  };
}

async function storeResponse(
  client: PoolClient,
  input: CreateReservationInput,
  status: number,
  body: unknown,
  reservationId: number | null,
): Promise<void> {
  await client.query(
    `UPDATE idempotency_keys
        SET response_status = $3, response_body = $4, reservation_id = $5
      WHERE diner_key = $1 AND idempotency_key = $2`,
    [input.dinerKey, input.idempotencyKey, status, JSON.stringify(body), reservationId],
  );
}

export async function emitOutbox(
  client: PoolClient,
  restaurantId: number,
  eventType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await client.query(
    'INSERT INTO outbox_events (restaurant_id, event_type, payload) VALUES ($1, $2, $3)',
    [restaurantId, eventType, JSON.stringify(payload)],
  );
}
