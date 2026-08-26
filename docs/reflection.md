# Part D — AI usage and reflection

## What I used it for

I used **Claude (Claude Code)** throughout, as a pair rather than a generator: in Part A to
argue the rejected alternatives as hard as it could, in Part B for mechanical volume
(schema DDL, route wiring, the React tree, CSS, test scaffolding), and in Part C as a second
pair of eyes *after* my own edge-case list — it caught real omissions along with filler I
cut, because a list where everything is important says nothing.

**Where I deliberately did not.** The two architectural decisions, because I have to defend
them against people who will push back. The concurrency test's assertions, because an AI
that writes both the implementation and its test will write one that passes for the wrong
reason — and that is the test whose failure means the business is broken. The performance
math in §2 of Part C, because fluent-and-wrong arithmetic is this tool's signature failure
mode and those numbers are load-bearing.

## Where it was wrong

**The one that mattered: a design that was correct but not live.** The first booking
transaction was exactly what the architecture document describes — read occupancy, pick a
free table, insert occupation rows, let the exclusion constraint arbitrate, retry on
`23P01`. Every review of it, mine included, confirmed the safety property and moved on.

Under load it fell over: the concurrency test failed about one run in six, 40 simultaneous
bookings taking **15–20 seconds** and returning **~18 HTTP 500s**, sometimes with zero
successes for a table that was demonstrably free. The cause was `deadlock detected`
(`40P01`) — exclusion constraints make a conflicting insert *wait* rather than fail fast,
so N transactions reaching M candidate tables in different orders produce wait cycles that
PostgreSQL breaks by killing a victim after a one-second delay. I saw it only after turning
the test-mode logger back on, and only because the suite fires real parallel HTTP requests
at a real PostgreSQL; a mocked or single-threaded test would have passed forever.

Its first fix was to randomise which of several equally-good tables each booking picks,
spreading the herd. That measurably reduced retries and I rejected it: it lowers the
*probability* of a cycle without removing it, makes assignment nondeterministic for hosts,
and turns a correctness question into a statistical one. The fix is
`pg_advisory_xact_lock(ns, restaurant_id)` at the top of allocation — one well-defined
write order per restaurant, held for the ~5–15 ms of a transaction, never taken by reads.
But adding a lock to a design whose thesis is "the database is the arbiter" is how that
thesis gets hollowed out, so the lock is documented as a *liveness* optimisation and
`server/test/constraint.test.ts` attacks the schema with raw SQL — no application code, no
lock — proving one seating survives. Delete the lock tomorrow and nobody is double-booked;
bookings just get slow at peak.

**The embarrassing one: a confirmation screen that deleted itself.** The AI guarded the
booking sheet on `seatingMinutes`, which comes from availability — so the success handler's
own refresh flipped it to null, unmounting the sheet and destroying the confirmation the
diner had not read yet. A plausible-looking line of JSX that silently breaks the one thing
the flow exists to do; found by clicking the button and watching, not by review. (Two
smaller ones are in `docs/notes.md`: a constraint test that was really measuring pool
starvation, and a closed `tstzrange` that would have cost every table a turn every night.)

**The pattern in all of them:** it is reliably good at what you asked for and reliably
blind to what you did not think to ask about. Every one was caught by *running the system*.

## If I had one more week

1. **No-show handling** — arrival state, grace period, auto-release. The biggest gap
   between a correct system and one a restaurant would pay for.
2. **Drain the outbox** into a relay worker: the rows are already written transactionally,
   so one service unlocks notifications, the tablet stream, and cache invalidation.
3. **The availability cache from §2 of Part C**, with a load test — I would rather say
   "measured" than "calculated".
4. **Auth and rate limiting**: what makes this demo-only rather than merely incomplete.
5. **The waitlist experience from §4 of Part C** — the item I most want to build, which is
   why it is fifth and not first.
6. **A host view** off the outbox, and **occupancy-aware allocation** with a harness proving
   it beats greedy best-fit. Part A spends real effort on tablet sync and none is built.
