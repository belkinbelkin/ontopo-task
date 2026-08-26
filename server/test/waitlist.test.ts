import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, pool } from '../src/db/pool.js';
import { cancelReservation, createReservation } from '../src/domain/booking.js';
import { getWaitlistEntry, joinWaitlist, promoteFromWaitlist } from '../src/domain/waitlist.js';
import { createRestaurant, futureSlot, resetDatabase } from './helpers.js';

/**
 * "A cancellation frees a table; people on the waitlist should get the spot —
 * without a race between two waiting diners."
 */
describe('waitlist', () => {
  afterAll(async () => {
    await closePool();
  });

  let restaurantId: number;
  const at20 = () => futureSlot('20:00');

  beforeEach(async () => {
    await resetDatabase();
    const restaurant = await createRestaurant({
      slug: 'waitlist-room',
      tables: [{ code: 'W1', capacity: 2 }],
    });
    restaurantId = restaurant.id;
  });

  const book = async (who: string, partySize = 2, startsAt = at20()) =>
    createReservation({
      restaurantSlug: 'waitlist-room',
      partySize,
      startsAt,
      dinerKey: `diner-${who}`,
      guestName: who,
      idempotencyKey: `key-${who}-${startsAt.getTime()}`,
    });

  const join = async (who: string, partySize = 2) =>
    joinWaitlist({
      restaurantSlug: 'waitlist-room',
      partySize,
      windowStart: at20(),
      windowEnd: new Date(at20().getTime() + 30 * 60_000),
      dinerKey: `diner-${who}`,
      guestName: who,
    });

  it('gives a freed table to the first person in line', async () => {
    const booked = await book('holder');
    expect(booked.status).toBe(201);
    const publicId = (booked.body as any).reservation.publicId;

    const first = await join('first-in-line');
    const second = await join('second-in-line');

    const cancelled = await cancelReservation(publicId, 'diner-holder');
    const promotion = await promoteFromWaitlist(restaurantId, cancelled.freed);

    expect(promotion).not.toBeNull();
    expect(promotion!.guestName).toBe('first-in-line');
    expect(promotion!.tables).toEqual(['W1']);

    expect((await getWaitlistEntry(first.publicId)).status).toBe('promoted');
    // Only one table opened up, so the second person is still waiting.
    expect((await getWaitlistEntry(second.publicId)).status).toBe('waiting');
  });

  it('promotes a real, held reservation — not a notification to race for', async () => {
    const booked = await book('holder');
    const publicId = (booked.body as any).reservation.publicId;
    await join('lucky');

    const cancelled = await cancelReservation(publicId, 'diner-holder');
    const promotion = await promoteFromWaitlist(restaurantId, cancelled.freed);

    // The table is genuinely occupied by the promoted diner: someone browsing
    // at that exact moment cannot take it out from under them.
    const contender = await createReservation({
      restaurantSlug: 'waitlist-room',
      partySize: 2,
      startsAt: at20(),
      dinerKey: 'diner-contender',
      guestName: 'contender',
      idempotencyKey: 'key-contender-01',
    });
    expect(contender.status).toBe(409);

    const { rows } = await pool.query<{ origin: string }>(
      'SELECT origin FROM reservations WHERE public_id = $1',
      [promotion!.reservationPublicId],
    );
    expect(rows[0]!.origin).toBe('waitlist_promotion');
  });

  it('never promotes the same entry twice, even from two simultaneous cancellations', async () => {
    // Two tables, two bookings, both cancelled at the same instant, one person
    // waiting. Without SKIP LOCKED both cancellations could try to promote them.
    await resetDatabase();
    const restaurant = await createRestaurant({
      slug: 'double-free',
      tables: [
        { code: 'D1', capacity: 2 },
        { code: 'D2', capacity: 2 },
      ],
    });

    const mk = (who: string) =>
      createReservation({
        restaurantSlug: 'double-free',
        partySize: 2,
        startsAt: at20(),
        dinerKey: `diner-${who}`,
        guestName: who,
        idempotencyKey: `key-${who}-x`,
      });
    const a = await mk('holder-a');
    const b = await mk('holder-b');
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);

    const entry = await joinWaitlist({
      restaurantSlug: 'double-free',
      partySize: 2,
      windowStart: at20(),
      windowEnd: new Date(at20().getTime() + 30 * 60_000),
      dinerKey: 'diner-only-waiter',
      guestName: 'only-waiter',
    });

    const [cancelA, cancelB] = await Promise.all([
      cancelReservation((a.body as any).reservation.publicId, 'diner-holder-a'),
      cancelReservation((b.body as any).reservation.publicId, 'diner-holder-b'),
    ]);

    const promotions = await Promise.all([
      promoteFromWaitlist(restaurant.id, cancelA.freed),
      promoteFromWaitlist(restaurant.id, cancelB.freed),
    ]);

    // Exactly one promotion, one reservation, one waitlist entry consumed.
    expect(promotions.filter(Boolean)).toHaveLength(1);
    expect((await getWaitlistEntry(entry.publicId)).status).toBe('promoted');

    const { rows } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM reservations
        WHERE origin = 'waitlist_promotion' AND status = 'confirmed'`,
    );
    expect(rows[0]!.count).toBe(1);
  });

  it('skips someone whose party no longer fits and seats the next person', async () => {
    await resetDatabase();
    const restaurant = await createRestaurant({
      slug: 'mismatch',
      tables: [
        { code: 'M1', capacity: 2 },
        { code: 'M2', capacity: 6 },
      ],
    });

    // Fill the 6-top and then free it; a party of six is ahead in line but the
    // freed window belongs to the 2-top.
    const small = await createReservation({
      restaurantSlug: 'mismatch',
      partySize: 2,
      startsAt: at20(),
      dinerKey: 'diner-small-holder',
      guestName: 'small-holder',
      idempotencyKey: 'key-small-holder',
    });
    const big = await createReservation({
      restaurantSlug: 'mismatch',
      partySize: 6,
      startsAt: at20(),
      dinerKey: 'diner-big-holder',
      guestName: 'big-holder',
      idempotencyKey: 'key-big-holder-1',
    });
    expect(small.status).toBe(201);
    expect(big.status).toBe(201);

    const window = {
      windowStart: at20(),
      windowEnd: new Date(at20().getTime() + 30 * 60_000),
    };
    const sixTop = await joinWaitlist({
      restaurantSlug: 'mismatch',
      partySize: 6,
      ...window,
      dinerKey: 'diner-waiting-six',
      guestName: 'waiting-six',
    });
    const couple = await joinWaitlist({
      restaurantSlug: 'mismatch',
      partySize: 2,
      ...window,
      dinerKey: 'diner-waiting-two',
      guestName: 'waiting-two',
    });

    // The 2-top frees up. The party of six is first in line but cannot use it.
    const cancelled = await cancelReservation(
      (small.body as any).reservation.publicId,
      'diner-small-holder',
    );
    const promotion = await promoteFromWaitlist(restaurant.id, cancelled.freed);

    expect(promotion!.guestName).toBe('waiting-two');
    expect((await getWaitlistEntry(sixTop.publicId)).status).toBe('waiting');
    expect((await getWaitlistEntry(couple.publicId)).status).toBe('promoted');
  });

  // Someone can be waiting for 20:00 here and, in the meantime, book 20:00
  // somewhere else — or get promoted for an overlapping window first. The
  // promoter must skip them and seat the next person rather than blowing up or
  // handing them a second table they cannot use.
  //
  // This also pins the constraint-name check in trySeatWaitlistEntry: it is the
  // only path that reaches the diner-window exclusion, so if that constraint is
  // ever renamed, this test fails instead of the branch silently going dead.
  it('skips someone already booked for an overlapping window', async () => {
    await resetDatabase();
    const restaurant = await createRestaurant({
      slug: 'double-dip',
      tables: [
        { code: 'D1', capacity: 2 },
        { code: 'D2', capacity: 2 },
      ],
    });

    const bookAt = (who: string, table: string) =>
      createReservation({
        restaurantSlug: 'double-dip',
        partySize: 2,
        startsAt: at20(),
        dinerKey: `diner-${who}`,
        guestName: who,
        idempotencyKey: `key-${who}-${table}`,
      });

    // Both 2-tops are taken; 'eager' holds one of them.
    const eagerHolds = await bookAt('eager', 'D1');
    const otherHolds = await bookAt('other', 'D2');
    expect(eagerHolds.status).toBe(201);
    expect(otherHolds.status).toBe(201);

    const window = {
      windowStart: at20(),
      windowEnd: new Date(at20().getTime() + 30 * 60_000),
    };
    // 'eager' waitlists for the same window they are already booked for —
    // hoping for a better table — and is ahead of 'patient' in line.
    const eager = await joinWaitlist({
      restaurantSlug: 'double-dip',
      partySize: 2,
      ...window,
      dinerKey: 'diner-eager',
      guestName: 'eager',
    });
    const patient = await joinWaitlist({
      restaurantSlug: 'double-dip',
      partySize: 2,
      ...window,
      dinerKey: 'diner-patient',
      guestName: 'patient',
    });

    const cancelled = await cancelReservation(
      (otherHolds.body as any).reservation.publicId,
      'diner-other',
    );
    const promotion = await promoteFromWaitlist(restaurant.id, cancelled.freed);

    expect(promotion).not.toBeNull();
    expect(promotion!.guestName).toBe('patient');
    expect((await getWaitlistEntry(eager.publicId)).status).toBe('waiting');
    expect((await getWaitlistEntry(patient.publicId)).status).toBe('promoted');
  });

  it('reports queue position among people competing for the same window', async () => {
    await join('first-in-line');
    const second = await join('second-in-line');
    const third = await join('third-in-line');

    expect((await getWaitlistEntry(second.publicId)).position).toBe(2);
    expect((await getWaitlistEntry(third.publicId)).position).toBe(3);
  });

  it('does nothing when nobody is waiting for that window', async () => {
    const booked = await book('holder');
    const cancelled = await cancelReservation(
      (booked.body as any).reservation.publicId,
      'diner-holder',
    );
    expect(await promoteFromWaitlist(restaurantId, cancelled.freed)).toBeNull();
  });

  it('treats a double cancellation as a no-op rather than an error', async () => {
    const booked = await book('holder');
    const publicId = (booked.body as any).reservation.publicId;

    const first = await cancelReservation(publicId, 'diner-holder');
    expect(first.alreadyCancelled).toBe(false);
    const second = await cancelReservation(publicId, 'diner-holder');
    expect(second.alreadyCancelled).toBe(true);
  });
});
