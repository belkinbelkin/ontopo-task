import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { closePool, pool } from '../src/db/pool.js';
import { getAvailability } from '../src/domain/availability.js';
import { createReservation } from '../src/domain/booking.js';
import { getLayout } from '../src/domain/restaurants.js';
import { seatingDurationMinutes } from '../src/domain/time.js';
import { createRestaurant, futureDate, futureSlot, resetDatabase } from './helpers.js';

/**
 * Availability is an allocation question, not a seat count. These tests are the
 * ones a "seats remaining" implementation fails.
 */
describe('availability', () => {
  afterAll(async () => {
    await closePool();
  });
  beforeEach(async () => {
    await resetDatabase();
  });

  const book = async (
    slug: string,
    partySize: number,
    startsAt: Date,
    who: string,
  ) =>
    createReservation({
      restaurantSlug: slug,
      partySize,
      startsAt,
      dinerKey: `diner-${who}`,
      guestName: who,
      idempotencyKey: `key-${who}-${startsAt.getTime()}`,
    });

  it('seats a party of four on 2+2 when both real four-tops are gone', async () => {
    await createRestaurant({
      slug: 'combo',
      tables: [
        { code: 'F1', capacity: 4 },
        { code: 'W1', capacity: 2 },
        { code: 'W2', capacity: 2 },
      ],
      adjacency: [['W1', 'W2']],
    });
    const at20 = futureSlot('20:00');

    const first = await book('combo', 4, at20, 'alice');
    expect(first.status).toBe(201);
    expect((first.body as any).reservation.tables).toEqual(['F1']);

    // The only remaining seats are two separate 2-tops. A counter says
    // "4 seats left" and would be right by accident; the point is that it is
    // only bookable because W1 and W2 are adjacent.
    const second = await book('combo', 4, at20, 'bob');
    expect(second.status).toBe(201);
    expect((second.body as any).reservation.tables.sort()).toEqual(['W1', 'W2']);
  });

  it('refuses a party of four when the two free 2-tops are not adjacent', async () => {
    // Same seat count as the previous test. Different answer, because seats are
    // not the question.
    await createRestaurant({
      slug: 'no-combo',
      tables: [
        { code: 'F1', capacity: 4 },
        { code: 'W1', capacity: 2 },
        { code: 'W2', capacity: 2 },
      ],
      adjacency: [],
    });
    const at20 = futureSlot('20:00');

    expect((await book('no-combo', 4, at20, 'alice')).status).toBe(201);
    const second = await book('no-combo', 4, at20, 'bob');
    expect(second.status).toBe(409);
    expect((second.body as any).error.code).toBe('SLOT_UNAVAILABLE');
  });

  it('only combines tables that are physically connected in a row', async () => {
    // T1-T2-T3 in a line. T1+T3 is not a thing: you cannot push two tables
    // together through a third one that is occupied.
    await createRestaurant({
      slug: 'line',
      tables: [
        { code: 'L1', capacity: 2 },
        { code: 'L2', capacity: 2 },
        { code: 'L3', capacity: 2 },
      ],
      adjacency: [
        ['L1', 'L2'],
        ['L2', 'L3'],
      ],
    });
    const at20 = futureSlot('20:00');

    // Seat a couple at the middle table, then ask for four.
    const couple = await book('line', 2, at20, 'carol');
    expect(couple.status).toBe(201);
    expect((couple.body as any).reservation.tables).toEqual(['L1']);

    // L1 taken → the only remaining pair is L2+L3, which are adjacent.
    const quad = await book('line', 4, at20, 'dave');
    expect(quad.status).toBe(201);
    expect((quad.body as any).reservation.tables.sort()).toEqual(['L2', 'L3']);
  });

  it('blocks every slot whose seating window overlaps an existing booking', async () => {
    // One table, one booking at 20:00 for 90 minutes. 19:00 through 21:15 must
    // all disappear — a naive "is 20:00 taken?" check leaves them bookable.
    await createRestaurant({
      slug: 'window',
      tables: [{ code: 'O1', capacity: 2 }],
    });
    await book('window', 2, futureSlot('20:00'), 'erin');

    const layout = await getLayout('window');
    const result = await getAvailability(layout, futureDate(), 2);
    const unavailable = result.slots.filter((s) => !s.available).map((s) => s.time);

    // 90-minute seating: anything starting from 18:45 (ends 20:15) to 21:15.
    expect(unavailable).toContain('20:00');
    expect(unavailable).toContain('19:00');
    expect(unavailable).toContain('21:15');
    // 21:30 starts exactly when the seating ends — still bookable.
    expect(result.slots.find((s) => s.time === '21:30')?.available).toBe(true);
    expect(result.slots.find((s) => s.time === '18:15')?.available).toBe(true);
  });

  it('uses the party-size seating ladder, so a big party blocks more of the evening', async () => {
    await createRestaurant({
      slug: 'ladder',
      tables: [{ code: 'B1', capacity: 6 }],
    });
    const layout = await getLayout('ladder');
    expect(seatingDurationMinutes(layout.seatingRules, 2)).toBe(90);
    expect(seatingDurationMinutes(layout.seatingRules, 4)).toBe(120);
    expect(seatingDurationMinutes(layout.seatingRules, 6)).toBe(150);

    const forTwo = await getAvailability(layout, futureDate(), 2);
    const forSix = await getAvailability(layout, futureDate(), 6);
    expect(forTwo.seatingDurationMinutes).toBe(90);
    expect(forSix.seatingDurationMinutes).toBe(150);
  });

  it('reports how many options are left, so the UI can say "last table"', async () => {
    await createRestaurant({
      slug: 'scarcity',
      tables: [
        { code: 'S1', capacity: 2 },
        { code: 'S2', capacity: 2 },
      ],
    });
    const layout = await getLayout('scarcity');
    const at20 = futureSlot('20:00');

    let result = await getAvailability(layout, futureDate(), 2);
    expect(result.slots.find((s) => s.time === '20:00')?.optionsRemaining).toBe(2);

    await book('scarcity', 2, at20, 'frank');
    result = await getAvailability(layout, futureDate(), 2);
    expect(result.slots.find((s) => s.time === '20:00')?.optionsRemaining).toBe(1);

    await book('scarcity', 2, at20, 'grace');
    result = await getAvailability(layout, futureDate(), 2);
    const slot = result.slots.find((s) => s.time === '20:00');
    expect(slot?.available).toBe(false);
    expect(slot?.optionsRemaining).toBeNull();
  });

  it('frees the table again on cancellation', async () => {
    await createRestaurant({ slug: 'freeing', tables: [{ code: 'C1', capacity: 2 }] });
    const at20 = futureSlot('20:00');
    const created = await book('freeing', 2, at20, 'heidi');
    const publicId = (created.body as any).reservation.publicId;

    const layout = await getLayout('freeing');
    expect(
      (await getAvailability(layout, futureDate(), 2)).slots.find((s) => s.time === '20:00')
        ?.available,
    ).toBe(false);

    const { cancelReservation } = await import('../src/domain/booking.js');
    await cancelReservation(publicId, 'diner-heidi');

    expect(
      (await getAvailability(layout, futureDate(), 2)).slots.find((s) => s.time === '20:00')
        ?.available,
    ).toBe(true);
    // The occupation row is gone; the reservation stays as history.
    const { rows } = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM table_occupations',
    );
    expect(rows[0]!.count).toBe(0);
  });

  it('refuses times the restaurant does not sell', async () => {
    await createRestaurant({
      slug: 'grid',
      tables: [{ code: 'G1', capacity: 2 }],
      opensAt: '18:00',
      lastSeatingAt: '22:00',
    });

    // Off-grid by seven minutes: allowing it would fragment the slot grid for
    // everyone else.
    const offGrid = new Date(futureSlot('20:00').getTime() + 7 * 60_000);
    await expect(
      createReservation({
        restaurantSlug: 'grid',
        partySize: 2,
        startsAt: offGrid,
        dinerKey: 'diner-offgrid',
        guestName: 'Off Grid',
        idempotencyKey: 'key-offgrid-01',
      }),
    ).rejects.toMatchObject({ code: 'SLOT_NOT_OFFERED' });

    // After the last seating.
    await expect(
      createReservation({
        restaurantSlug: 'grid',
        partySize: 2,
        startsAt: futureSlot('23:00'),
        dinerKey: 'diner-late-01',
        guestName: 'Too Late',
        idempotencyKey: 'key-late-0001',
      }),
    ).rejects.toMatchObject({ code: 'SLOT_NOT_OFFERED' });
  });

  it('refuses a party no table or combination can seat', async () => {
    await createRestaurant({
      slug: 'small-room',
      tables: [
        { code: 'M1', capacity: 2 },
        { code: 'M2', capacity: 2 },
      ],
      adjacency: [['M1', 'M2']],
    });
    await expect(
      createReservation({
        restaurantSlug: 'small-room',
        partySize: 8,
        startsAt: futureSlot('20:00'),
        dinerKey: 'diner-big-001',
        guestName: 'Big Party',
        idempotencyKey: 'key-big-00001',
      }),
    ).rejects.toMatchObject({ code: 'PARTY_TOO_LARGE' });
  });

  // The date picker stops at 14 days, but the API is the only place the rule
  // actually holds: cancelling is free, so an unbounded horizon means one
  // script can hold every table on every future peak night at zero cost.
  it('refuses bookings past the advance-booking horizon', async () => {
    await createRestaurant({
      slug: 'horizon',
      tables: [{ code: 'H1', capacity: 2 }],
    });

    const wayOut = futureSlot('20:00', { daysAhead: config.maxAdvanceDays + 1 });
    await expect(
      createReservation({
        restaurantSlug: 'horizon',
        partySize: 2,
        startsAt: wayOut,
        dinerKey: 'diner-horizon',
        guestName: 'Far Future Fred',
        idempotencyKey: 'key-horizon-01',
      }),
    ).rejects.toMatchObject({ code: 'BEYOND_BOOKING_HORIZON' });

    // ...and the day just inside it still books, so the bound is a policy and
    // not an accidental off-by-one that silently shortens the calendar.
    const justInside = futureSlot('20:00', { daysAhead: config.maxAdvanceDays - 1 });
    const ok = await createReservation({
      restaurantSlug: 'horizon',
      partySize: 2,
      startsAt: justInside,
      dinerKey: 'diner-inside-1',
      guestName: 'Just Inside Ivy',
      idempotencyKey: 'key-inside-001',
    });
    expect(ok.status).toBe(201);
  });
});
