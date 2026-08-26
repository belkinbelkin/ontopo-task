import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import { ApiError, OVERLOAD_CODES, badRequest } from './lib/errors.js';
import { getAvailability } from './domain/availability.js';
import { getLayout, listRestaurants } from './domain/restaurants.js';
import { cancelReservation, createReservation } from './domain/booking.js';
import { getReservation, listReservationsForDiner } from './domain/reservations.js';
import {
  getWaitlistEntry,
  joinWaitlist,
  leaveWaitlist,
  promoteFromWaitlist,
} from './domain/waitlist.js';
import {
  availabilityQuery,
  createReservationBody,
  joinWaitlistBody,
} from './routes/schemas.js';
import { seatingDurationMinutes } from './domain/time.js';
import { pool } from './db/pool.js';

/**
 * There is no auth in this slice (explicitly out of scope). The client mints a
 * stable random key, stores it locally and sends it on every call; everything
 * that would key off a user id keys off this instead, so adding real auth later
 * is a swap of this one function.
 */
function dinerKeyOf(request: FastifyRequest): string {
  const key = request.headers['x-diner-key'];
  const value = Array.isArray(key) ? key[0] : key;
  if (!value || value.length < 8 || value.length > 128) {
    throw badRequest('Missing or malformed X-Diner-Key header.', 'MISSING_DINER_KEY');
  }
  return value;
}

function idempotencyKeyOf(request: FastifyRequest): string {
  const key = request.headers['idempotency-key'];
  const value = Array.isArray(key) ? key[0] : key;
  if (!value || value.length < 8 || value.length > 200) {
    throw badRequest(
      'Reservation requests require an Idempotency-Key header.',
      'MISSING_IDEMPOTENCY_KEY',
    );
  }
  return value;
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    // Quiet during tests unless TEST_LOG is set — a failing concurrency test
    // needs the real error, not a silenced one.
    logger:
      process.env.NODE_ENV === 'test' && !process.env.TEST_LOG
        ? false
        : { level: process.env.LOG_LEVEL ?? 'info' },
    // Behind a load balancer the real client IP matters for rate limiting.
    trustProxy: true,
    // In tests, tear down keep-alive sockets immediately on close so the suite
    // does not sit waiting out an idle HTTP connection.
    forceCloseConnections: process.env.NODE_ENV === 'test' ? true : 'idle',
    genReqId: () => crypto.randomUUID(),
  });

  await app.register(cors, {
    origin: true,
    allowedHeaders: ['content-type', 'idempotency-key', 'x-diner-key'],
    exposedHeaders: ['idempotent-replay'],
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.status(error.status).send(error.toJSON());
    }
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Some fields are invalid.',
          issues: (error as z.ZodError).issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        },
      });
    }
    // Contention or timeouts under load are capacity problems, not bugs. The
    // client is told to retry (with the same idempotency key, so a retry can
    // never duplicate a booking that actually committed).
    const pgCode = (error as { code?: string }).code;
    if (pgCode && OVERLOAD_CODES.includes(pgCode)) {
      request.log.warn({ pgCode, url: request.url }, 'database under contention');
      return reply.status(503).header('retry-after', '1').send({
        error: {
          code: 'HIGH_DEMAND',
          message: 'This restaurant is booking up fast right now. Try again in a moment.',
          retryable: true,
        },
      });
    }

    const fallback = error as Error & { statusCode?: number };
    if (fallback.statusCode === 400) {
      return reply.status(400).send({
        error: { code: 'BAD_REQUEST', message: fallback.message },
      });
    }
    // Anything reaching here is a bug. The diner gets a request id, not a stack.
    request.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Something went wrong on our side.',
        requestId: request.id,
      },
    });
  });

  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });

  // -------------------------------------------------------------------------
  // Discovery
  // -------------------------------------------------------------------------
  app.get('/api/restaurants', async () => ({ restaurants: await listRestaurants() }));

  app.get('/api/restaurants/:slug', async (request) => {
    const { slug } = request.params as { slug: string };
    const layout = await getLayout(slug);
    return {
      restaurant: {
        slug: layout.restaurant.slug,
        name: layout.restaurant.name,
        cuisine: layout.restaurant.cuisine,
        neighborhood: layout.restaurant.neighborhood,
        timezone: layout.restaurant.timezone,
        opensAt: layout.restaurant.opensAt.slice(0, 5),
        lastSeatingAt: layout.restaurant.lastSeatingAt.slice(0, 5),
        slotIntervalMinutes: layout.restaurant.slotIntervalMinutes,
        maxPartySize: Math.min(
          layout.restaurant.maxPartySize,
          layout.groups.reduce((max, g) => Math.max(max, g.capacity), 0),
        ),
        tables: layout.tables.map((t) => ({
          code: t.code,
          capacity: t.capacity,
          section: t.section,
        })),
        seatingRules: layout.seatingRules,
      },
    };
  });

  // -------------------------------------------------------------------------
  // Availability — the read path. No allocation is written here.
  // -------------------------------------------------------------------------
  app.get('/api/restaurants/:slug/availability', async (request) => {
    const { slug } = request.params as { slug: string };
    const query = availabilityQuery.parse(request.query);
    const layout = await getLayout(slug);
    const availability = await getAvailability(layout, query.date, query.partySize);
    return {
      restaurant: { slug: layout.restaurant.slug, name: layout.restaurant.name },
      ...availability,
    };
  });

  // -------------------------------------------------------------------------
  // Reservations — the write path.
  // -------------------------------------------------------------------------
  app.post('/api/restaurants/:slug/reservations', async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const body = createReservationBody.parse(request.body);
    const dinerKey = dinerKeyOf(request);
    const idempotencyKey = idempotencyKeyOf(request);

    const result = await createReservation({
      restaurantSlug: slug,
      partySize: body.partySize,
      startsAt: new Date(body.startsAt),
      dinerKey,
      guestName: body.guestName,
      guestPhone: body.guestPhone ?? null,
      notes: body.notes ?? null,
      idempotencyKey,
    });

    // Lets the client (and the test suite) tell a fresh booking from a replay
    // without changing the body it has to parse.
    reply.header('idempotent-replay', String(result.replayed));
    return reply.status(result.status).send(result.body);
  });

  app.get('/api/reservations', async (request) => {
    const dinerKey = dinerKeyOf(request);
    return { reservations: await listReservationsForDiner(dinerKey) };
  });

  app.get('/api/reservations/:publicId', async (request) => {
    const { publicId } = request.params as { publicId: string };
    return { reservation: await getReservation(publicId) };
  });

  app.post('/api/reservations/:publicId/cancel', async (request) => {
    const { publicId } = request.params as { publicId: string };
    const dinerKey = dinerKeyOf(request);

    const cancelled = await cancelReservation(publicId, dinerKey);

    // Freeing a table immediately offers it to the waitlist. Done inline here
    // so the demo is observable in one request; in production this is the
    // outbox worker draining `reservation.cancelled` (docs/architecture.md §1.5).
    let promotion = null;
    if (!cancelled.alreadyCancelled) {
      promotion = await promoteFromWaitlist(cancelled.restaurantId, cancelled.freed);
    }

    return {
      reservation: await getReservation(publicId),
      // Demo-only visibility: a real diner would never be told who took their
      // table. Kept because it makes the waitlist mechanism observable.
      waitlistPromotion: promotion
        ? {
            guestName: promotion.guestName,
            partySize: promotion.partySize,
            time: promotion.time,
            tables: promotion.tables,
          }
        : null,
    };
  });

  // -------------------------------------------------------------------------
  // Waitlist
  // -------------------------------------------------------------------------
  app.post('/api/restaurants/:slug/waitlist', async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const body = joinWaitlistBody.parse(request.body);
    const dinerKey = dinerKeyOf(request);
    const entry = await joinWaitlist({
      restaurantSlug: slug,
      partySize: body.partySize,
      windowStart: new Date(body.windowStart),
      windowEnd: new Date(body.windowEnd),
      dinerKey,
      guestName: body.guestName,
      guestPhone: body.guestPhone ?? null,
    });
    return reply.status(201).send({ waitlistEntry: entry });
  });

  app.get('/api/waitlist/:publicId', async (request) => ({
    waitlistEntry: await getWaitlistEntry((request.params as { publicId: string }).publicId),
  }));

  app.post('/api/waitlist/:publicId/leave', async (request) => {
    const { publicId } = request.params as { publicId: string };
    await leaveWaitlist(publicId, dinerKeyOf(request));
    return { status: 'left' };
  });

  // Exposed so the UI can label the seating length before a booking exists.
  app.get('/api/restaurants/:slug/seating-duration', async (request) => {
    const { slug } = request.params as { slug: string };
    const { partySize } = z.object({ partySize: z.coerce.number().int().min(1) }).parse(
      request.query,
    );
    const layout = await getLayout(slug);
    return { minutes: seatingDurationMinutes(layout.seatingRules, partySize) };
  });

  return app;
}
