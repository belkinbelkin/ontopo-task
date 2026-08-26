import { z } from 'zod';

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');

export const partySize = z.coerce.number().int().min(1).max(30);

export const availabilityQuery = z.object({
  date: isoDate,
  partySize,
});

export const createReservationBody = z.object({
  partySize,
  /** Absolute instant of the slot start, as returned by the availability API. */
  startsAt: z.string().datetime({ offset: true }),
  guestName: z.string().trim().min(1).max(120),
  guestPhone: z.string().trim().max(40).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const joinWaitlistBody = z.object({
  partySize,
  windowStart: z.string().datetime({ offset: true }),
  windowEnd: z.string().datetime({ offset: true }),
  guestName: z.string().trim().min(1).max(120),
  guestPhone: z.string().trim().max(40).optional().nullable(),
});
