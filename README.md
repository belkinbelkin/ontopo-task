# Ontopo — reservation core

A working vertical slice of a restaurant reservation system: React UI → HTTP API →
PostgreSQL, built around one hard requirement — **two people competing for the last
table can never both get it**.

The interesting part of this repository is not the amount of code. It is where the
correctness lives: in a PostgreSQL exclusion constraint, not in application logic.

**Documents**

| | |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Part A — architecture at full scale, two key decisions, failure analysis, deferrals |
| [docs/edge-cases.md](docs/edge-cases.md) | Part C — edge cases (handled vs. knowingly not), the broad-search performance math, production infrastructure, one idea I'd ship |
| [docs/reflection.md](docs/reflection.md) | Part D — AI usage, where it was wrong, what one more week would buy |
| [docs/notes.md](docs/notes.md) | Working notes kept while building — raw material for the above |

---

## Run it

One command. Requires Docker.

```bash
docker compose up --build
```

Then open **http://localhost:3000**. The API is on `:4000`, PostgreSQL on `:5433`.
The API migrates and seeds on boot, so there is no second step.

> Ports 3000 / 4000 / 5433 are deliberately non-default so the demo does not collide
> with a Postgres you already run locally.

### Run the tests

The test suite runs against a **real PostgreSQL**, because the guarantee being
tested is a PostgreSQL guarantee. A mocked test here would prove nothing.

```bash
docker compose up -d db && npm install && npm test
```

42 tests, ~2 seconds. They create and migrate a separate `ontopo_test` database
automatically.

### Develop

```bash
docker compose up -d db && npm install && npm run migrate && npm run seed
```

```bash
npm run dev:server
```

```bash
npm run dev:web
```

---

## What it does

- **See what is truly available.** Pick a date and party size, get the times where a
  table *or an adjacent combination* is free for the **entire** seating window.
- **Book with immediate confirmation** — and when the slot goes in the moment you
  click, get a designed screen with real alternatives and a waitlist option.
- **Cancel**, which frees the table and hands it to the first person waiting, with no
  race between two waiting diners.
- **Join the waitlist** when nothing fits, and get a real booking — not a
  notification to race for — when a table opens.

The demo seed is a 10-table restaurant with tonight's prime time mostly sold, so the
sold-out, last-table and available states are all visible on first load.

---

## How double-booking is prevented

Availability is an **allocation** question, not a counter. "Four seats left" cannot
express "free only if T1 and T2 are pushed together". So the system stores what
actually happens in the room:

```sql
CREATE TABLE table_occupations (
  table_id       bigint    NOT NULL,
  reservation_id bigint    NOT NULL,
  during         tstzrange NOT NULL,   -- [start, start + seating duration)
  CONSTRAINT table_occupations_no_overlap
    EXCLUDE USING gist (table_id WITH =, during WITH &&)
);
```

One row per physical table, all inserted in **one transaction**, so a 2+2 combination
commits completely or not at all. The half-open range means a 20:00–21:30 seating
leaves 21:30 bookable.

A booking transaction reads current occupancy, picks the best free assignment, and
writes it. If a rival commits first, the insert is rejected with SQLSTATE `23P01`; we
roll back to a savepoint, **re-read**, and try the next candidate. When nothing fits,
the diner gets a 409 carrying alternatives computed from that same fresh read.

**Why this design and not a lock or a version counter:** because correctness stops
depending on application code being right. A future walk-in feature, a buggy service,
a hand-written SQL fix at 2am — none of them can commit an overlapping seating. The
alternatives considered and rejected are in [docs/architecture.md §2.1](docs/architecture.md).

There is also a `pg_advisory_xact_lock` per restaurant in the booking transaction.
It is **not** the safety mechanism — it is there because contention produced
*deadlocks* (see below). Remove it and double-booking is still impossible; bookings
just get slower under load. `server/test/constraint.test.ts` proves that by attacking
the schema with raw SQL and no application code at all.

### Idempotency

`POST /reservations` requires an `Idempotency-Key` header. The key row is written
**inside** the booking transaction, not checked before it — so there is no window
between "have I seen this key?" and "write the reservation". A concurrent retry
blocks on the unique index until the first attempt commits, then replays the stored
response byte for byte (`idempotent-replay: true`).

A retry of a request that *lost* the race replays the same 409, rather than getting a
second attempt: a network retry is the same user intent, not a new one.

Two browser tabs produce two *different* keys, so idempotency cannot catch that. A
second exclusion constraint on `(diner_key, during)` does.

---

## API

Endpoints were designed from the user stories, not handed down.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/restaurants` | |
| `GET` | `/api/restaurants/:slug` | Layout, hours, seating rules |
| `GET` | `/api/restaurants/:slug/availability?date&partySize` | Read path — never touches allocation |
| `POST` | `/api/restaurants/:slug/reservations` | Requires `Idempotency-Key`; `201`, or `409` + alternatives |
| `GET` | `/api/reservations` | This diner's bookings |
| `POST` | `/api/reservations/:id/cancel` | Frees tables, promotes the waitlist |
| `POST` | `/api/restaurants/:slug/waitlist` | Join with an acceptable time window |
| `GET` | `/api/waitlist/:id` | Status and queue position |

Every request carries `X-Diner-Key` — a random id the browser mints on first visit
and keeps in local storage. There is no auth in this slice (explicitly out of scope);
everything that would key off a user id keys off this instead, so adding real auth
means replacing one function.

**Errors** are always `{ "error": { "code", "message", ... } }`. The codes worth
knowing: `SLOT_UNAVAILABLE` (409, carries `alternatives`), `DUPLICATE_RESERVATION`
(409), `IDEMPOTENCY_KEY_REUSED` (422), `HIGH_DEMAND` (503, retryable),
`SLOT_NOT_OFFERED` (400), `PARTY_TOO_LARGE` (400).

---

## Tests

```
test/constraint.test.ts     the schema alone refuses overlapping seatings — raw SQL, no app code
test/concurrency.test.ts    30 parallel HTTP bookings for one table → exactly one 201
test/idempotency.test.ts    retries (sequential and parallel) never create a second booking
test/availability.test.ts   whole-window checks, 2+2 combinations, adjacency, cancellation
test/waitlist.test.ts       promotion order, no double promotion from simultaneous cancels
test/allocation.test.ts     pure logic: combinations, half-open overlap, DST, seating ladder
```

The concurrency test is the one the assignment asks for. It builds a restaurant with
exactly one table, fires 30 real HTTP requests through a real server at a real
database, and asserts one `201`, twenty-nine `409`, zero `500`, one occupation row,
and zero overlapping rows by direct SQL.

---

## Assumptions

- **No accounts.** A browser-generated diner key stands in for identity. It is a
  bearer token in practice: whoever holds it can cancel that booking.
- **Seating duration is policy data**, not a constant — `seating_rules` rows per
  restaurant. Defaults follow the brief: ≤2 → 90 min, 3–4 → 120, 5+ → 150.
- **Adjacency is explicit data.** Tables combine only if an edge exists, and only in
  *connected* runs — T1+T3 is not a combination if T2 sits between them.
- **Allocation is greedy best-fit**: fewest wasted seats, then fewest tables, then
  stable by id. Not occupancy-optimal, and deliberately so — see
  [docs/edge-cases.md](docs/edge-cases.md).
- **One service window per day** (`opens_at` → `last_seating_at`), no per-weekday
  hours, no closures, no holidays. Real data, not a real calendar.
- **Bookings are capped at 60 days out** (`MAX_ADVANCE_DAYS`). Free cancellation plus
  an unbounded horizon is free inventory squatting, so the bound is enforced in the
  API, not just in the date picker. A real deployment sets it per restaurant.
- **Waitlist promotion auto-confirms** rather than placing a time-limited hold. The
  race-critical part (single-claim with `FOR UPDATE SKIP LOCKED`) is implemented and
  tested; the hold needs an expiry worker, which is scope rather than insight.
- **The cancel response reveals who got the freed table.** That is demo-only, so the
  waitlist mechanism is observable in one request. It would not ship.
- **Times are handled in the restaurant's timezone**, stored as absolute
  `timestamptz`. A slot time that does not exist on a DST spring-forward date is
  dropped rather than silently shifted.

---

## Multiple server instances

**Nothing changes for correctness.** The guarantee is an exclusion constraint inside
the shared database, so N API containers behind a load balancer are as safe as one.
The same holds for the advisory lock (`pg_advisory_xact_lock` is cluster-wide, not
per-connection-pool) and for waitlist promotion (`FOR UPDATE SKIP LOCKED` is what
makes two instances unable to promote the same entry).

What *would* need attention as instances multiply:

- **The layout cache is per process.** Today each instance caches a restaurant's
  tables and adjacency for 30 seconds, so a table added at 20:00 can be invisible to
  one instance for half a minute. Move to a shared cache invalidated by an outbox
  `layout.changed` event.
- **The waitlist promotion runs inline in the cancel request.** It is safe to run
  concurrently, but it belongs in a worker draining `outbox_events`, leased so that
  N instances do not all poll the same rows. `SKIP LOCKED` already makes that safe;
  it just is not wired up.
- **Nothing drains `outbox_events`.** Every state change already writes one inside
  its transaction. A relay is needed before events are worth anything.
- **Connection pooling.** Each instance holds up to 30 connections; past roughly a
  dozen instances that exceeds a default `max_connections`. PgBouncer in transaction
  mode — with the caveat that session-level advisory locks would break under it, so
  the `_xact_` variant used here is the correct one and must stay that way.
- **Migrations** are already advisory-locked so two instances booting together cannot
  both apply `001`.

---

## What I would change before a production launch

In priority order.

1. **Auth, and make the diner key stop being a bearer token.** Anyone with a
   reservation id and its diner key can cancel it. Fine for a demo, unacceptable live.
2. **Drain the outbox.** A relay process feeding cache invalidation, the host tablet
   stream, and notifications. Everything else is already written to make this a
   one-service addition.
3. **Rate limiting and abuse control.** Nothing stops one client from firing a
   thousand bookings a second, and reservations have real resale value. Bookings
   are already bounded to `MAX_ADVANCE_DAYS` (60) so nobody can squat next New
   Year's Eve today, but that is a policy bound, not a rate limit.
4. **Lock CORS down to the real web origin.** `app.ts` reflects any origin
   (`origin: true`) so the demo runs from any host or port. In production this is a
   single allow-list of the diner web origin — a deliberate demo setting, not an
   oversight.
5. **Observability.** The counters in `bookingMetrics` are a placeholder for real
   metrics: exclusion conflicts/sec, booking latency p99, advisory-lock wait time,
   409-with-no-alternatives rate. See [docs/edge-cases.md §3](docs/edge-cases.md).
6. **The availability cache.** At demo scale the allocation sweep runs per request.
   The seam is one function; the math for the real thing is in the edge-cases doc.
7. **A real migration tool** with down-migrations and a gated deploy step, instead of
   the ~40-line runner and `AUTO_MIGRATE=true` here.
8. **Waitlist holds with expiry**, no-show handling, and per-restaurant policy
   management.

---

## Layout

```
server/src/domain/     the business: allocation, availability, booking, waitlist, time
server/src/db/         pool, migrations, seed
server/src/routes/     request schemas
server/src/app.ts      HTTP surface and error mapping
server/test/           six suites, all against real PostgreSQL
web/src/               React app: components, api client, design tokens
docs/                  Parts A, C, D and the working notes
```

**Node 20 · TypeScript · Fastify · PostgreSQL 16 · React 19 · Vite · Vitest.**
PostgreSQL rather than SQLite because the concurrency guarantee has to hold against
real parallel connections — which is the entire point of the assignment.
