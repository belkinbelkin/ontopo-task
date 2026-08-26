# Ontopo Reservation Platform — Architecture

Scope: availability + reservation system at full scale — ~3,000 restaurants, ~40,000 concurrently
active users on a holiday-eve peak competing for a few thousand desirable slots, one host tablet
per restaurant that must reflect an up-to-date picture.

## 0. Scale reality check (drives every decision below)

Before choosing components, size the problem honestly:

- **Writes are bounded by supply, not demand.** 40,000 users can *want* 20:00 slots, but only a
  few thousand reservations can ever succeed — a restaurant has ~10–30 tables and a slot grid.
  Even if every one of 3,000 restaurants confirmed a booking every 10 seconds all evening, that is
  **~300 successful writes/sec** platform-wide. Peak *attempted* bookings (incl. losers) might be
  5–10× that. This is comfortable single-primary PostgreSQL territory.
- **Reads dominate by orders of magnitude.** 40k concurrent users refreshing availability →
  tens of thousands of availability reads/sec. The read path must not touch the allocation logic
  or the primary DB.
- **Contention is extremely localized:** the fight is per restaurant × per slot. Global
  coordination is unnecessary; correctness only needs to be enforced at the level of one
  restaurant's tables.

Conclusions: split read and write paths; serve reads from a cache that tolerates seconds of
staleness; make the write path strictly correct with the database as the single arbiter.
No sharding, no distributed consensus, no booking queue in v1 — the math doesn't justify them.

## 1. Architecture diagram & end-to-end flow at peak

```mermaid
flowchart LR
    subgraph Clients
        D[Diner web / mobile]
        H[Host tablet - React Native]
    end

    subgraph Edge
        LB[Load balancer / CDN]
    end

    subgraph Stateless services
        API[Booking API - Node.js xN]
        AV[Availability read service - Node.js xN]
        RT[Realtime gateway - WebSocket xN]
        WK[Async workers: waitlist, notifications]
    end

    R[(Redis: availability cache + pub/sub)]
    PG[(PostgreSQL primary + sync replica + read replicas)]

    D -->|search availability| LB --> AV
    AV -->|cache read| R
    AV -.->|cache miss: recompute| PG
    D -->|reserve / cancel / waitlist| LB --> API
    API -->|ACID txn, exclusion constraint| PG
    PG -->|outbox events| WK
    WK -->|invalidate + publish| R
    R -->|pub/sub| RT
    RT -->|event stream, per-restaurant seq| H
    H -->|host ops: walk-in, move, sync| LB --> API
```

**Reservation flow at 20:00 on a holiday eve:**

1. **Search.** Diner picks date + party size. The availability service answers from a
   **precomputed per-restaurant availability cache** in Redis (per date × party size → list of
   bookable start times, recomputed on every booking event). Staleness ≤ a few seconds. The
   primary DB never sees browse traffic.
2. **Reserve.** Diner picks 20:00 → `POST /reservations` with a client-generated
   **idempotency key**. A stateless API node runs **one PostgreSQL transaction**: pick a concrete
   table (or adjacent combination) that is free for the whole seating window, insert the
   reservation + one occupation row per physical table. A DB **exclusion constraint** makes
   overlapping occupations impossible (§2.1). Commit = confirmed, ~10–30 ms.
3. **Lost the race.** If every candidate assignment conflicts, the API returns **409 with freshly
   computed alternative times** (±2h) and a one-tap "join waitlist" option. The diner understands
   what happened and what to do next — this state is a first-class product screen, not an error.
4. **Fan-out.** Commit also writes an event to a **transactional outbox** (same txn). A worker
   relays events → invalidates the Redis cache entry → publishes on pub/sub → the realtime
   gateway pushes to the restaurant's tablet (per-restaurant monotonic sequence numbers) and to
   any diner-facing surfaces.
5. **Cancellation → waitlist.** Cancel frees the tables (delete occupations) in a txn + outbox
   event. A waitlist worker claims the head of the queue with `SELECT … FOR UPDATE SKIP LOCKED`
   (two workers can never promote the same entry), places a **time-limited hold** on the freed
   capacity, and notifies the diner; confirm converts the hold, expiry releases it to the next in
   line. No race between two waiting diners because promotion is single-claimed at the DB.

## 2. Two key decisions

### 2.1 Preventing double-booking under high contention

**Chosen: the database is the arbiter — per-table occupation rows guarded by an exclusion
constraint, allocation inside one ACID transaction.**

```sql
CREATE TABLE table_occupations (
  table_id       bigint  NOT NULL,
  reservation_id bigint  NOT NULL,
  during         tstzrange NOT NULL,   -- [start, start + seating duration)
  EXCLUDE USING gist (table_id WITH =, during WITH &&)
);
```

A reservation for a combined table (2+2) inserts **one row per physical table** in the same
transaction — all-or-nothing. The booking transaction:

1. Read the restaurant's tables + current occupations for the window.
2. Compute candidate assignments (smallest adequate table first, then adjacent combinations).
3. Insert reservation + occupation rows for the best candidate.
4. On exclusion-constraint violation (a rival committed first), retry with the next candidate
   (bounded, ~3 attempts); if none fit → 409 + alternatives.

Why this wins: **correctness does not depend on application code being right.** Any code path —
diner booking, walk-in from the tablet, waitlist promotion, a buggy future service — physically
cannot commit an overlap. Combinations are handled naturally (multi-row atomic insert), and the
serialization point is per *table*, so contention on one hot restaurant doesn't slow others. It
also holds unchanged across N server instances, because the constraint lives in the shared DB.

**One correction learned from building it (Part B).** The constraint guarantees
*correctness*; it does not guarantee *liveness*. Under 30+ simultaneous bookings
for one room, transactions block on each other's pending occupation rows and —
because different transactions reach different candidate tables in different
orders — form wait cycles. PostgreSQL breaks a cycle by aborting a victim after
`deadlock_timeout`, so a fifth of the batch failed and the batch took 15 seconds.
The fix is a `pg_advisory_xact_lock(ns, restaurant_id)` taken at the top of the
allocation function: seating writes for one restaurant acquire one well-defined
order, so no cycle can form. It is held for ~5–15 ms, never taken by the read
path, and never contended across restaurants — one restaurant sustains ~70–200
confirmed bookings/sec against the ~100 seatings it sells in a whole evening.

This does not move the safety property into the lock. Delete the lock and
double-booking is still impossible; bookings just get slower at peak. That
distinction is tested directly: `server/test/constraint.test.ts` attacks the
schema with raw SQL, no application code and no lock, and still proves exactly
one seating survives.

**Rejected — distributed locks (Redis) around slot booking.** Correctness moves from the
database to lock discipline: TTL expiry mid-transaction, process crash between lock and commit,
and split-brain during Redis failover all reopen the double-booking window (Redlock's known
weaknesses). We'd hold locks over allocation of *multiple* tables → lock ordering/deadlock
complexity. And Redis isn't the source of truth, so lock state and DB state can diverge — the
exact failure the lock was meant to prevent.

**Rejected — optimistic concurrency on a per-restaurant/slot version (or slot counters).**
Availability is an *allocation* question, not a counter — "2 seats left" cannot express "free
only if T1+T2 are combined". A coarse per-restaurant version makes every booking at a hot
restaurant conflict with every other one → retry storms exactly at peak. Fine-grained
per-table versions end up re-implementing, in application code, what the exclusion constraint
gives natively and infallibly.

**Rejected (as v1) — serialize each restaurant through a single writer (partitioned queue /
actor per restaurant).** Correct, and the right evolution path at 100× scale, but it adds a
broker, consumer lifecycle, and an async-response problem (diner waits on a consumer) to solve
contention that §0 shows a single Postgres handles with tens of ms transactions. Noted as the
documented escape hatch if per-restaurant write contention ever becomes real.

### 2.2 Host tablet sync: realtime, offline, and the walk-in conflict

**Chosen: server-authoritative event stream + offline op queue with deterministic reconciliation
("physical reality wins").**

- **Online:** the tablet holds a local replica of the table map and consumes the restaurant's
  event stream over WebSocket. Every event carries a **per-restaurant monotonic sequence
  number**; the tablet acks the last seq it applied. Gap detected → fetch missed range over
  HTTP → replay. Push latency target < 1 s.
- **Offline:** the tablet keeps functioning on local state (the problem statement guarantees
  unreliable Wi-Fi). Host actions — seat a walk-in, move a party, mark done — are appended to a
  **local op log** with client-generated op IDs (idempotent on replay).
- **Reconnect:** (1) pull server events since last acked seq, replay; (2) push the op log; each
  op goes through the *same booking transaction* as any reservation (§2.1 — so even offline-born
  ops can't create overlaps when they land).
- **The conflict** — walk-in physically seated at T5 vs. an online reservation allocated T5 at
  the same moment: **the walk-in wins, because the diner is already in the chair** — no software
  can un-seat them. The system then immediately tries to **re-allocate the online reservation**
  to another table/combination inside a transaction (diners book a *time*, not a table number —
  reassignment is invisible to them). Only if nothing fits does it degrade: flag the host with a
  clear "needs attention" card, notify the diner proactively with alternatives + a goodwill
  gesture. The conflict resolution is a *domain policy*, executed deterministically on the
  server — not a data-layer merge.

**Rejected — CRDTs / last-write-wins state merge.** Table allocation has a global invariant
(no overlapping seatings) that CRDTs cannot express; convergence is guaranteed but *validity* is
not. LWW is worse: a timestamp decides between "party of 6 already eating" and "online booking",
and can silently drop the seated party. Conflicts here need domain policy, not generic merge.

**Rejected — tablet as source of truth (offline-first master).** If the master is offline,
online booking for that restaurant halts — unacceptable on a peak evening, and it inverts
reality: the vast majority of bookings originate server-side. Multi-device restaurants (host
stand + manager phone) would then need master election on flaky Wi-Fi.

**Rejected — thin client (tablet always online).** Fails the stated environment (unreliable
restaurant Wi-Fi). A host who cannot seat walk-ins during a 10-minute outage on Valentine's Day
will abandon the product — the restaurant's fallback is a paper napkin, and rightly so.

## 3. Failure analysis

**F1 — PostgreSQL primary fails over mid-peak.**
Managed failover to the **synchronous replica**, ~10–30 s of write unavailability; committed
reservations survive (sync replication = RPO 0 — we accept the small write-latency tax, because
a "confirmed" booking that evaporates is the worst outcome this business has).
*Diner:* searches keep working (Redis + read replicas); booking attempts get a designed
"high demand — retrying" state; the client auto-retries with the same idempotency key, so
requests that committed just before the crash return the existing confirmation instead of
double-booking. *Restaurant:* tablet keeps serving from local state; a staleness banner appears
after N seconds without heartbeat; on recovery the event stream resumes from last acked seq.
Waitlist/notification workers pause (their state is in Postgres) and resume — outbox guarantees
no lost events.

**F2 — Tablet offline for an hour, comes back with changes.**
During the outage the server kept accepting online bookings (server-authoritative), and the host
kept seating walk-ins locally. On reconnect: replay server events → push op log → per-op
transactional application → conflicts resolved by §2.2 policy. *Restaurant:* host gets a
**reconciliation summary** — "while offline: 4 new reservations, 1 conflict needing attention" —
rather than a silently mutated table map. *Diner:* a booking whose table was taken by a walk-in
is transparently reassigned; only in the no-capacity case do they get a proactive notification
with alternatives. Residual risk (accepted): during the offline window the two sides can
genuinely oversell the same last table — reconciliation makes it visible within seconds of
reconnect instead of at the restaurant door.

**F3 — Client retry creates a duplicate request.**
Network dies after the server committed; the client retries. The retry carries the same
**idempotency key** (unique-constrained, stored with the reservation in the booking txn): the
server recognizes it and returns the *original* confirmation — no second reservation, no 409.
*Diner:* sees one confirmed booking; the failure is invisible. *Restaurant:* one party, one
table — no phantom no-show inflating occupancy. Keys are scoped per diner and retained ~48 h,
after which a stale retry fails safely (validation) rather than double-booking. A *different*
key for the same diner/time (double-submit from two tabs) is caught by a same-diner overlapping-
reservation check — returned as "you already have a booking at 20:00".

## 4. What we are not building (v1)

| Deferred | Why |
|---|---|
| Booking queue / single-writer-per-restaurant | §0 math: Postgres handles peak writes with margin; documented as the scale-out path. |
| Database sharding / multi-region active-active | 3k restaurants fit one primary + replicas; active-active reintroduces the double-booking problem as cross-region conflict resolution. Single write region + failover replica. |
| Optimal seating optimization (max occupancy packing) | Greedy "smallest adequate table first" is good enough for v1 and predictable for hosts; global optimization changes assignments under diners' feet and is a product feature (Part C §4 territory), not a correctness need. |
| CRDT-grade offline merge on the tablet | Op-log + server policy covers the real cases; full offline merge is enormous complexity for marginal gain. |
| Per-restaurant custom policies UI (durations, combination rules, pacing) | Modeled as *data* (config tables) from day one, but no management UI — seeded/ops-edited until restaurants demand self-serve. |
| Payments / deposits / no-show fees | Separate PCI-scoped integration; changes conversion funnel; not needed to prove the core. |
| Auth & accounts | Orthogonal, commodity (assignment also excludes it). Idempotency and waitlist identity use a client-supplied diner identity. |
| Analytics / BI pipeline | Outbox events are the future firehose; consuming them is post-v1. |

---

## 5. What Part B actually implements, and where it differs

The vertical slice in this repository is exactly the §2.1 design: the allocation
transaction, the exclusion constraint, idempotency keys written inside the
booking transaction, cancellation → race-free waitlist promotion, and the
availability computation. Two deliberate differences from the document above,
both listed again in `docs/edge-cases.md`:

- **Waitlist promotion auto-confirms** instead of placing the time-limited hold
  described in §1.5. The race-critical half — single-claiming the head of the
  queue with `FOR UPDATE SKIP LOCKED`, and writing the promotion through the same
  allocation transaction — is implemented and tested. The hold plus expiry needs
  a scheduled worker, which is scope, not insight.
- **No Redis availability cache and no outbox relay.** Both seams exist:
  availability reads go through a single function (`loadOccupancy`), and every
  state change writes an `outbox_events` row inside its transaction. Nothing
  drains that table yet — the point is that the write side is already correct for
  the day something does.

The advisory lock in §2.1 is the one thing in the implementation that the
original design did not contain. It was added because the tests found the
deadlock, not because it was foreseen — see `docs/reflection.md`.
