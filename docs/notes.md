# Working notes

Raw material for the reflection and edge-case documents. Written as things
happened, not reconstructed afterwards.

---

## 2026-08-26 — Deadlock storm under contention (AI got this wrong, tests caught it)

**What happened.** The first version of the booking transaction was exactly what
the architecture document describes and what the AI assistant produced happily:
read occupancy → pick the best free table → insert occupation rows → let the
exclusion constraint arbitrate → retry on `23P01`. The concurrency test passed.

Then it started failing intermittently — roughly 1 run in 6. The symptom was
bad: a batch of 40 simultaneous bookings would take **15–20 seconds** and return
**~18 HTTP 500s**, sometimes with *zero* successful bookings for a table that was
demonstrably free.

**Root cause.** `logger: false` in test mode was hiding the actual error. With
logging turned on: `deadlock detected` (SQLSTATE 40P01).

Exclusion constraints make a conflicting insert *wait* on the conflicting
transaction rather than failing immediately. With N transactions and M candidate
tables, transaction A can be waiting on B's pending row for table 1 while B waits
on C for table 2 and C waits on A for table 1 — a wait cycle. PostgreSQL breaks
it by killing a victim, and only after `deadlock_timeout` (1 s by default), which
is where the 15-second batches came from.

**First fix, rejected.** Randomising the choice among equally-good free tables
("spread the herd"). It measurably reduced retries — but it does not remove the
possibility of a cycle, it makes table assignment nondeterministic for hosts, and
it turns a correctness question into a probability. Reverted.

**Actual fix.** `pg_advisory_xact_lock(namespace, restaurant_id)` taken at the
top of `allocateSeating` (server/src/domain/booking.ts). Seating writes for one
restaurant now have a single, well-defined order, so no cycle can form. The lock
is held for one short transaction (~5–15 ms) and never taken by the read path.

**The part worth stating plainly:** the lock is an optimisation for *liveness*,
not the safety mechanism. Double-booking is prevented by the exclusion
constraint, which is why `test/constraint.test.ts` attacks the schema with raw
SQL and no application code at all — if someone deletes the advisory lock, that
test still passes and no diner is double-booked; they would just see slower
bookings under peak load.

**Result:** 15/15 clean runs, ~630 ms per suite, no 500s.

**Lesson recorded for Part D:** the AI wrote a design that was *correct* and not
*live*. The exclusion constraint genuinely does prevent double-booking, so every
review of the code — mine included — kept confirming the safety property and
missed that the system could still fail everyone at peak. The test suite only
caught it because it fires real parallel HTTP at a real database; a mocked or
single-threaded test would have shipped this.

Follow-on: PostgreSQL contention codes (`40P01`, `55P03`, `57014`, `40001`) now
map to a retryable **503 HIGH_DEMAND**, not a 500 — matching failure scenario F1
in the architecture document, where the diner sees a designed "high demand"
state and the client retries with the same idempotency key.

---

## 2026-08-26 — The confirmation screen that deleted itself

**What happened.** After a successful booking, the confirmation ticket appeared
for a fraction of a second and was replaced by an empty booking form. The
booking itself was fine — the diner just never got told.

**Root cause.** `App` rendered the sheet as
`{booking && date && seatingMinutes && <BookingSheet …/>}`, where
`seatingMinutes` was derived from the availability request. Success handlers
call `loadAvailability()`, which sets availability back to `loading`, so
`seatingMinutes` went `null`, the guard went false, and React **unmounted** the
sheet — taking its internal `confirmed` state with it. When availability came
back, `booking` was still set, so a *fresh* sheet mounted in its initial state.

**Fix.** Capture the seating duration when the slot is picked and keep it in the
`booking` state (web/src/App.tsx). The sheet no longer depends on data that is
allowed to disappear while it is open.

**Lesson:** rendering guards built out of loading state quietly become unmount
triggers. Anything holding state the user cares about must not be gated on data
that refetches underneath it.

---

## Decisions taken during Part B (with the alternative that lost)

- **`table_occupations` rows + GiST exclusion constraint** rather than a
  per-slot counter. Rejected the counter because availability is an allocation
  question — "2 seats left" cannot express "free only if T1+T2 are combined".
- **Idempotency key written inside the booking transaction**, not checked before
  it. A check-then-write has a gap; a concurrent retry blocks on the unique
  index instead, and replays the stored response once the first attempt commits.
- **Half-open `tstzrange`** so a 20:00–21:30 seating leaves 21:30 bookable.
  A closed range silently costs the restaurant a turn every night. Caught by
  writing the back-to-back test before trusting the range type.
- **The raw-SQL constraint test fires fewer inserts than the pool has
  connections.** The AI's version fired 50 through a 30-connection pool and
  flaked at exactly the 10-second connection timeout — it was measuring pool
  starvation, not the constraint. Left a comment on the number, because the
  next person will be tempted to raise it.
- **Cancelling deletes occupation rows** rather than filtering on
  `status <> 'cancelled'` in every availability query. The constraint only sees
  live rows, so freeing a table is a delete, not a convention the whole codebase
  has to remember.
- **Storing the 409 response under the idempotency key.** A network-level retry
  of a request that lost the race gets the same answer, not a second attempt.
  A genuinely new booking attempt is a new user action and carries a new key.
- **Waitlist promotion auto-confirms** rather than placing a time-limited hold.
  The hold described in architecture §1.5 needs an expiry worker; the
  race-critical part (`FOR UPDATE SKIP LOCKED` claiming) is implemented and
  tested. Deferral is listed in docs/edge-cases.md.
- **Layout cached in-process for 30 s.** Tables and adjacency change monthly;
  availability changes every second. This is also where the Redis availability
  cache attaches at scale.

## Edge cases noticed while building (for Part C)

- Spring-forward DST gap: a wall-clock slot time that does not exist on that
  date. `slotGrid` drops it rather than letting Luxon shift it into another hour.
- Seating windows that run past closing time — modelled `last_seating_at`
  separately from closing, because a 21:45 seating legitimately ends at 23:15.
- A diner double-submitting from two tabs with two different idempotency keys.
  Caught by an exclusion constraint on `(diner_key, during)`.
- Combination fragmentation: filling 2-tops in the wrong order can leave a room
  with four free 2-tops and no way to seat a party of four. Not solved; greedy
  best-fit is documented as a deliberate v1 choice.
