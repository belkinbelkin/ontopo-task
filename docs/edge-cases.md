# Part C — Edge cases, performance, infrastructure, and one idea worth shipping

---

## 1. Edge cases & production readiness

A reservation system is mostly edge cases wearing a trench coat. The naive version
— "is 20:00 taken? no? book it" — is wrong in at least a dozen ways before you get
to concurrency.

### 1.1 The map

Grouped by what actually breaks.

**Time is not a point.** A reservation occupies a *window*, and the window depends on
the party. Booking 20:00 for four blocks 19:00, 19:15 … 21:45 for that table. A
system that checks the slot rather than the window double-books on the second query
of its life. Related: back-to-back seatings (21:30 must be bookable when a
20:00–21:30 seating ends), seatings that run past closing time, and last-seating
time being a different concept from closing time.

**Time is not universal.** Slot grids live in the restaurant's wall clock. On a
spring-forward night some wall-clock times *do not exist*; on fall-back some occur
twice. A diner in London booking Tel Aviv has a different "today". Storing local
times, or doing slot arithmetic by adding milliseconds, produces bookings an hour off
twice a year — and the bug reports arrive on the two busiest weekends.

**Capacity is not a number.** "Four seats left" cannot distinguish "one free 4-top"
from "two free 2-tops on opposite sides of the room" from "two adjacent 2-tops". Only
the second and third have the same seat count; only the first and third can seat a
party of four. Combinations must be *connected* — T1 and T3 cannot be pushed together
through T2. And combining is not free: some rooms lose a seat to the join.

**Allocation choices have consequences.** Seating a couple at the 6-top costs the
restaurant a large party later. Filling 2-tops in the wrong order can leave a room
with plenty of free seats and no way to seat four — *fragmentation*. Greedy best-fit
is defensible; it is not optimal, and the gap is real money.

**Concurrency is not just "two people, one slot".** It is also: two people booking
overlapping windows on the same table; a walk-in seated by the host at the same
instant; a waitlist promotion racing a fresh booking; and — the one that surprised
me — enough concurrent bookings that transactions *deadlock* waiting on each other.

**Retries are indistinguishable from new intent.** A client whose network died cannot
tell whether the server committed. It retries. So does the tab the diner opened
twice, and the double-tap on a laggy phone. Two of those must not create a second
booking; the third carries a different key and needs a different defence.

**Cancellation is a state machine, not a delete.** Cancel twice. Cancel someone
else's. Cancel a booking that already started. Cancel while a waitlist promotion is
mid-flight. Cancel, then have the freed table taken by a browsing diner half a
millisecond before the waitlist worker gets to it.

**The waitlist is where trust dies.** Two people waiting for one table. A promotion
for a party of six when a 2-top freed up. A promotion nobody claims. A promotion sent
to somebody who already booked elsewhere. Position numbers that move backwards.

**People do not show up.** No-shows, late arrivals, parties of four that arrive as
six, and tables that go out of service mid-service. This is the single largest gap
between a correct reservation system and a useful one.

**Load has its own edge cases.** Retry storms after a blip, thundering herds on cache
expiry, a combinatorial layout that makes candidate enumeration explode, and clock
skew between application instances deciding what "now" means.

### 1.2 What I actually handled in Part B — and where

| Case | Where |
|---|---|
| Availability checks the **entire seating window**, not the slot | `server/src/domain/availability.ts` · `test/availability.test.ts` |
| Seating duration by party size, as **policy data** not a constant | `seating_rules` table · `domain/time.ts:seatingDurationMinutes` |
| Combinations only between **adjacent, connected** tables | `domain/allocation.ts:buildTableGroups` · `test/allocation.test.ts` |
| Seats lost when tables are joined | `restaurant_tables.seats_lost_when_combined` |
| A combination books **all-or-nothing** | one multi-row insert in one txn, `booking.ts:allocateSeating` |
| Back-to-back seatings are bookable (half-open ranges) | `tstzrange` `[start,end)` · `allocation.ts:overlaps` · tested |
| Two parallel bookings for the last table → exactly one wins | `table_occupations_no_overlap` · `test/concurrency.test.ts` |
| The same guarantee with **no application code at all** | `test/constraint.test.ts` (raw SQL) |
| **Deadlocks** between competing bookings | `pg_advisory_xact_lock` in `booking.ts:allocateSeating` |
| DB contention returns a retryable **503**, never a 500 | `lib/errors.ts:OVERLOAD_CODES` · `app.ts:92` |
| Booking transactions cannot pile up unboundedly | `SET LOCAL lock_timeout/statement_timeout`, `booking.ts:185` |
| Retry after a lost response returns the **original** booking | `idempotency_keys` written inside the txn, `booking.ts` |
| Retry of a *lost race* replays the same 409, not a second attempt | `booking.ts` → `storeResponse(…, 409, …)` |
| Same key + different payload → 422, not the wrong booking | `booking.ts:replayStoredResponse` — the fingerprint covers `notes` too · tested |
| Expired idempotency key fails safe rather than risking a duplicate | 48 h retention, `config.ts` |
| Same diner double-booking from two tabs (two different keys) | `diner_reservation_windows` exclusion constraint |
| Cancelling twice is a no-op | `booking.ts:cancelReservation` · tested |
| Cancelling someone else's booking → 403 | `booking.ts:cancelReservation` |
| Cancellation genuinely frees the table (delete, not a flag) | `DELETE FROM table_occupations` · tested |
| Two simultaneous cancellations never promote the same person twice | `FOR UPDATE SKIP LOCKED`, `waitlist.ts:190` · tested |
| A waitlist promotion cannot overbook | promotion goes through the same `allocateSeating` · tested |
| A waiting party that no longer fits is skipped, not left blocking | `waitlist.ts:trySeatWaitlistEntry` · tested |
| A waiting party already booked for that window is skipped, not double-seated | constraint checked **by name**, `waitlist.ts:trySeatWaitlistEntry` · tested |
| Booking an off-grid time (20:07) is refused | `booking.ts:validateBookingRequest` · tested |
| Booking in the past, or after the last seating, is refused | `booking.ts:427` / `:454` · tested |
| Booking years ahead to squat inventory is refused | `maxAdvanceDays` policy, `booking.ts:validateBookingRequest` · tested |
| A party no table or combination can seat → clear error with the real max | `PARTY_TOO_LARGE` · tested |
| DST spring-forward: a wall-clock slot that does not exist is dropped | `domain/time.ts:59` · tested across the Israeli DST boundary |
| Combination enumeration cannot explode on a pathological layout | `MAX_GROUPS` cap, `allocation.ts:9` |
| Two instances booting together cannot both run migration `001` | advisory lock in `db/migrate.ts` |
| Out-of-order availability responses cannot overwrite newer state | request token, `web/src/App.tsx:73` |
| The confirmation screen survives a background refetch | `web/src/App.tsx` — a bug I introduced and fixed; see `notes.md` |

### 1.3 What I did not handle — in the order I would fix it

**1. No-shows, late arrivals, and releasing an unclaimed table.**
Nothing marks a party as arrived, and nothing reclaims a table when they do not.
On a holiday eve this is the difference between a full room and a room with three
empty tables that were "booked". *Fix:* arrival state on the reservation, a grace
period per restaurant, an auto-release job, and — for peak nights only — a deposit.
It is first on the list because it is the largest gap between correct and useful.

**2. The waitlist promotion is not a worker.**
It runs inline inside the cancel request. Two consequences: a slow promotion slows
the diner's cancel, and if the instance dies between the cancel commit and the
promotion, the freed table sits unoffered until the next cancellation. *Fix:* drain
`outbox_events` — the rows are already being written transactionally, so this is a
relay process, not a redesign. The race-critical mechanism (`SKIP LOCKED`) does not
change at all.

**3. Waitlist holds with an expiry, and a way to decline.**
Promotion auto-confirms. That is race-free and honest, but it can hand someone a
table they no longer want, and their only exit is to cancel — which makes them feel
like they did something wrong. *Fix:* the time-limited hold from architecture §1.5,
plus a sweeper. Needs a scheduler; see §4 for what I would build instead.

**4. Occupancy optimisation and fragmentation.**
Greedy best-fit will fill four separate 2-tops and then refuse a party of four even
though the room is half empty. *Fix:* a slot-level packing pass that prefers
assignments preserving combinable pairs, plus periodic re-assignment of unstarted
bookings (invisible to diners, who book a time, not a table). This is genuinely hard
and genuinely valuable — it is the third candidate in §4.

**5. Pacing.** Nothing stops ten parties being seated at 20:00 and destroying the
kitchen. Real systems cap covers per slot. *Fix:* a per-restaurant covers-per-slot
policy row, checked in the same transaction.

**6. Calendars.** One service window per day, no per-weekday hours, closures,
holidays or private events. Modelled as a single `opens_at`/`last_seating_at` pair.

**7. Clock authority.** "Now" comes from Node in the domain layer and from
`now()` in SQL. On a skewed instance those disagree by seconds — enough to sell a
slot that has passed. *Fix:* one source, the database.

**8. Tables out of service.** A broken table needs a blackout with no reservation
behind it. The schema is close but `table_occupations.reservation_id` is `NOT NULL`,
so this needs a real (small) migration.

**9. Rate limiting and abuse.** Nothing stops a script taking every 20:00 slot in the
city. Peak restaurant reservations have resale value; this is not hypothetical.

**10. Cancel-after-seating.** Cancelling a booking that already started is allowed
and frees a table someone is sitting at. Should be blocked, or routed to the host.

**11. Idempotency key retention.** The table grows forever. A retention job matching
the 48 h window is a `DELETE`, and it is not written.

**12. Notifications.** A promoted diner finds out by polling in the UI. Real life
needs email/SMS/push, which is its own reliability problem.

**13. Hebrew and RTL.** An Israeli product with an English-only LTR interface is a
demo, not a product. No i18n layer exists.

**14. Accessibility beyond the basics.** Focus trapping, keyboard operation, labels,
`aria-live` and reduced-motion are implemented; a real screen-reader audit is not.

---

## 2. Performance: "a table for four tonight in Tel Aviv"

**The problem.** Hundreds of restaurants, one answer, under 500 ms — while
availability for a *single* restaurant requires solving an allocation problem, and
new reservations change the picture every second.

### 2.1 The approach: push, don't pull

Computing availability at read time is the obvious design and it fails. For one
restaurant/date/party size the sweep is: load occupations, then for each of ~24 slots
test candidate assignments until one is free. That is single-digit milliseconds — and
400 of them, against the primary, per search, is 400 queries and hundreds of
milliseconds before any of it leaves the datacentre.

So invert it. **Availability is recomputed when a booking changes, not when a diner
asks**, and the answer is stored in a shape a search can read in one round trip.

**The shape: one bitmap per (restaurant, date, party size).** The service day on a
15-minute grid is at most 64 slots, so "which start times can seat a party of *p*"
fits in a single `uint64`. Bit *i* set = a table or combination is free for the whole
seating window starting at slot *i*.

```
avail:{restaurantId}:{date}  →  80 bytes: uint64 × 10 party sizes
```

Party sizes above 10 are rare enough to fall back to a live computation.

**The read path** for "four people, tonight, around 20:00, Tel Aviv":

1. Resolve the city to a restaurant id list (cached; changes daily, not hourly) — say
   **400 ids**.
2. **One pipelined `MGET`** of 400 keys.
3. For each restaurant, take the `uint64` for party size 4 and `AND` it with a mask
   for the requested time band (19:30–21:00 → 7 bits). Non-zero → it has something,
   and the set bits *are* the offerable times.
4. Rank, take the top 20, hydrate names and photos from a second cache.

### 2.2 The math

**Latency, per search:**

| Step | Cost |
|---|---|
| City → ids (cached lookup) | ~0.2 ms |
| `MGET` 400 keys: RTT + Redis service time | ~1–2 ms |
| 400 × (one 64-bit AND + compare) | ~4,000 CPU cycles → **<0.05 ms** |
| Rank 400, hydrate top 20 | ~3–5 ms |
| **Server total** | **≈ 6–8 ms** |

Against a 500 ms budget that leaves ~490 ms for TLS, the internet and rendering.
The bitmap step is the cheap part *by design*: the expensive allocation reasoning
already happened, once, at write time.

**Read throughput.** 40,000 concurrent users, a search roughly every 10 s at peak
→ **4,000 searches/sec** → 1.6 M key reads/sec. Redis serves `MGET` at roughly
0.5–1 M keys/sec/core, so this is **2–4 replicas**, or one shard per region. API CPU:
4,000 × ~0.2 ms ≈ **1 core**.

**Memory.** 3,000 restaurants × 60 days of horizon × 80 bytes ≈ **14 MB** of payload,
call it 25–40 MB with Redis key overhead. It fits in RAM with four orders of magnitude
to spare — which is the real reason bitmaps are the right shape.

**Write/invalidation cost — the part that decides whether this works.**
From the scale analysis (architecture §0), successful writes peak around **300/sec**
platform-wide; with cancellations and host changes, call it **500 events/sec**.

Each event dirties exactly one `(restaurant, date)` key. Recomputing it means:
- read that restaurant's occupations for the date: ~30 tables × ~4 seatings = **~120 rows**;
- for 10 party sizes × 24 slots, walk candidate groups until one is free: on the order
  of **10⁴–10⁵ interval comparisons** → **0.5–2 ms of CPU**.

500 events/sec × 2 ms = **1 CPU core of recompute for the entire platform.** One
worker instance covers peak; two for redundancy. This is the number that makes the
whole design viable, and it is small because contention is local: a booking at one
restaurant invalidates one key, never a global index.

**Freshness.** Commit → outbox → relay → recompute → Redis lands in **tens of
milliseconds**. Coalescing dirty keys over a 100 ms window collapses bursts on a hot
restaurant from twenty recomputes into one.

### 2.3 The tradeoffs I am knowingly taking

- **Search results are stale by tens of milliseconds — sometimes seconds under a
  backlog.** A diner can click a time that just went. That is *fine*, and it is why
  the 409-with-alternatives screen is a designed product state rather than an error:
  **the cache is allowed to be wrong; the booking transaction is not.** Attempting to
  make search authoritative would put the allocation problem back on the read path
  and lose the 100× latency win to prevent an outcome we already handle well.
- **The bitmap answers "is anything free", not "which table".** Deliberate: the
  allocation decision belongs in the transaction, where it can be arbitrated. Anything
  that pre-assigns tables in a cache is a double-booking waiting to happen.
- **Precompute burns CPU on dates nobody searches.** Bounded by the horizon (a product
  decision) and cheap enough not to matter. Lazily materialising on first search would
  save that CPU and add a cold-start miss on exactly the queries that matter most.
- **A cache-miss stampede on a hot restaurant** is prevented by single-flight
  recompute per key, not by hoping.
- **Redis is a hard dependency of search.** If it dies, search degrades to a live
  per-restaurant computation against read replicas — slower, capped by a circuit
  breaker, but not an outage. Booking does not depend on Redis at all.

### 2.4 Rejected alternatives

- **Query Postgres per restaurant per search.** 400 queries × ~2 ms = ~800 ms, on the
  primary, per search. Fails the budget *and* puts browse traffic on the write path.
- **One big SQL query across all restaurants.** Availability is not expressible as a
  filter — it needs per-restaurant combination logic. Encoding that in SQL produces a
  query that is both unreadable and unindexable.
- **Materialised view refreshed on a timer.** Refresh cost scales with the whole
  table rather than the changed row, and staleness becomes minutes instead of
  milliseconds. Worse on both axes.
- **Elasticsearch as the availability index.** Fine for text and facets, and we would
  use it for discovery. It is the wrong tool for a bitmask updated 500 times a second.

---

## 3. Production infrastructure

Every component below earns its place by what breaks without it.

### 3.1 The minimal set to launch

| Component | Why this one | Without it |
|---|---|---|
| **Managed PostgreSQL, primary + *synchronous* standby, PITR** | Single source of truth and the thing that enforces no-double-booking. Synchronous because a "confirmed" booking that evaporates in a failover is the worst outcome this business has — worth the few ms of write latency. | RPO > 0: confirmed reservations vanish, diners arrive to no table. |
| **≥2 stateless API containers, ≥2 AZs, behind a load balancer** | The API holds no state, so this is pure availability plus rolling deploys. | One host or one deploy is an outage during service. |
| **One worker process** (outbox relay, waitlist promotion, expiry sweeps) | Separates "respond to the diner" from "fan out the consequences". | Promotions and cache invalidation ride on request threads and are lost when one dies. |
| **Redis (managed, replicated)** — availability cache + pub/sub | The read/write split in §2. Below ~100 restaurants you can genuinely launch without it. | Browse traffic lands on the primary; search latency and DB load both scale with users. |
| **CDN + object storage** for the web bundle | Static assets should never touch the origin. | Wasted origin capacity and slow first paint for the least valuable traffic. |
| **Secrets manager + IaC (Terraform)** | Database credentials in environment variables set by hand is how staging writes to production. | Unreproducible infrastructure and credential sprawl. |
| **CI running the concurrency and idempotency tests on every commit** | These are the tests that protect the only property that must never regress. | The guarantee silently degrades on some refactor six months from now. |
| **Observability: metrics, structured logs, traces, error tracking, uptime checks** | §3.3. | You find out from Twitter. |

### 3.2 What gets added as load grows

- **Read replicas** — availability cache misses, admin, analytics. Never the booking txn.
- **PgBouncer, transaction mode** once instance count × pool size approaches
  `max_connections`. Note: session-level advisory locks break under transaction
  pooling — the code uses `pg_advisory_xact_lock` specifically so this stays safe.
- **Redis sharding by region** when one node's `MGET` throughput becomes the ceiling.
- **A realtime gateway (WebSocket) + push infrastructure** for host tablets, once
  there are tablets. Sticky-free, driven off the pub/sub layer.
- **Partitioning** `reservations` and `table_occupations` by month; old partitions
  detach cheaply and the hot index stays small.
- **A search service (Elasticsearch)** when discovery becomes more than city + cuisine
  — availability stays in the bitmaps.
- **Multi-region reads, single write region.** Explicitly *not* active-active:
  cross-region write conflict resolution reintroduces exactly the double-booking
  problem the whole design exists to eliminate.
- **A queue in front of booking** only if per-restaurant write contention ever becomes
  real. The math says it will not; the escape hatch is documented in architecture §2.1.

### 3.3 Knowing it is broken before customers call

Most dashboards measure the system. The one that matters measures the *business*.

**The alert I would set up first — and if I only got one, the only one:**

> **Confirmed bookings per minute, compared to the same weekday and hour last week.**
> Page at −40 % for five minutes.

Nothing else catches as much. A bad deploy, a failed migration, a Redis outage, a
timezone bug that hides every evening slot, an availability regression that shows
"fully booked" everywhere — all of them show up here, and several of them show up
*nowhere else*, because every individual component is happily reporting 200s while
selling nothing.

Then, in descending order of "tells you something the above cannot":

- **Synthetic canary.** Book and cancel a table at a hidden test restaurant every
  60 seconds, through the public API, from outside the VPC. It is the only check that
  exercises the whole path, and it fails before real diners do.
- **409 with zero alternatives, as a rate.** Every one is a diner told "no" with
  nowhere to go. Rising means either genuine sell-out (good, tell the restaurants) or
  a broken allocator (bad, page someone).
- **Outbox lag** — age of the oldest unpublished row. If the relay stalls, search goes
  quietly stale and nothing else notices. Alert above 5 seconds.
- **Booking p99 latency, exclusion-conflict rate, advisory-lock wait time.** These
  three together are the shape of contention. Conflicts rising with flat latency is
  healthy competition; lock wait rising is a restaurant about to become a queue.
- **HTTP 503 (`HIGH_DEMAND`) rate.** We degrade instead of failing — but a degradation
  nobody watches is just a failure with better manners.
- **Database:** replication lag, connection-pool saturation, CPU, longest transaction,
  deadlocks/sec. Deadlocks/sec is on this list because of what §1.2 found: it was
  zero right up until it was the whole problem.
- **Redis:** hit rate, memory, evictions. An eviction here means recomputation storms.
- **Client-side:** booking funnel drop-off, and the frequency of the "slot just taken"
  screen. If that screen appears too often, availability is too stale and the number
  to tune is the relay, not the copy.

Logs are structured JSON with a request id on every line and no diner PII. Traces
(OpenTelemetry) cover the booking transaction specifically, because "which of the
seven statements was slow" is the question you actually have at 21:00 on a Friday.

---

## 4. One improvement I would be proud to ship

### The honest waitlist: a probability, and a backup you don't lose

**The problem with every waitlist.** Waiting is a bet you have to fund. To wait for
20:00 at the restaurant you want, you have to *not* book the 20:30 you could have had.
So people do the rational thing: they book the sure thing, ignore the waitlist, and
the restaurant's cancellations go unsold. The waitlist is not untrusted because the
technology is bad. It is untrusted because it asks the diner to take all the risk.

Two changes fix that.

**1. Tell them the truth, as a number.**
Replace "you are #4 in line" — which is unfalsifiable and moves for reasons nobody
explains — with a live estimate: *"About a 65 % chance of a table by 20:30."*

The estimate is computable from data the system already produces. For a given
restaurant, weekday, party size and lead time, we know the historical distribution of
cancellations in the remaining window, and we know how many people are ahead in the
queue for an overlapping window. That is a straightforward survival model: expected
freed windows in the remaining time versus queue depth ahead of you. Version one can
be a rolling 8-week empirical rate per (restaurant, weekday, hour-band) — no ML, a
SQL query and a lookup table — and it will already be dramatically more honest than a
position number.

The point is not precision. It is that **20 % is a useful answer.** It tells the diner
to book elsewhere, which is the outcome they want and the outcome that stops them
resenting us.

**2. Let them hold a backup while they wait.**
When you join the waitlist for 20:00, you may also take a real, confirmed booking at
20:30 as a backup. If the 20:00 comes through, the backup is released **in the same
transaction** that promotes you. You are never double-booked, you never have to
remember to cancel, and waiting costs you nothing.

**How I would build it.** Most of the machinery exists.
- The promotion transaction already creates the new reservation and updates the
  waitlist entry atomically; releasing the linked backup is one more `DELETE` from
  `table_occupations` and a status update inside the same transaction. Correctness
  comes free from the exclusion constraint — no new safety reasoning.
- The backup link is a nullable `backup_reservation_id` on `waitlist_entries`, plus a
  rule that the backup must be for the same diner and must not overlap the waitlisted
  window (the existing `diner_reservation_windows` constraint enforces exactly that,
  for free).
- The probability model is a nightly aggregate over `reservations` where
  `status='cancelled'`, bucketed by restaurant × weekday × hour-band × lead time,
  cached in Redis and read at render time. A batch job and a lookup.
- The UI change is the smallest part and the most important: a percentage that updates
  while you wait, and a single line — *"You keep your 20:30 either way."*

**The tradeoff, stated plainly.** Backup holds consume real inventory. A 20:30 held as
insurance is a table another diner could have booked outright, and if the 20:00 comes
through it is released — possibly too late to resell. That is a genuine cost to the
restaurant, and it is why this ships with guardrails rather than as an open promise:
one backup per diner; backups only on slots with slack (the bitmaps in §2 already know
which those are); backups released the instant a promotion lands, not at the end of
the evening; and a per-restaurant switch, because a restaurant that is 100 % booked
every night wants none of this while one fighting for weeknight covers wants all of it.

There is a second, subtler cost: publishing a probability means publishing being
wrong. If we say 65 % and a diner does not get a table, we own that in a way "#4 in
line" never made us own anything. I think that is the right trade — a number you can
be held to is the only kind worth showing — but it is a commitment, not a feature.
