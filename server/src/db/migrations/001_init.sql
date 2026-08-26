-- ============================================================================
-- Ontopo reservation core — initial schema
--
-- The central design decision (architecture doc §2.1) is encoded here:
-- the DATABASE is the arbiter of double-booking, not application code.
-- Every seating — diner reservation, waitlist promotion, host walk-in — must
-- land as rows in `table_occupations`, where a GiST exclusion constraint makes
-- two overlapping seatings of the same physical table physically impossible.
-- ============================================================================

-- gist_btree lets an exclusion constraint mix an equality column (table_id)
-- with a range column (during) in one index.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------------------
-- Restaurants and their (data-driven) policies
-- ---------------------------------------------------------------------------
CREATE TABLE restaurants (
  id                  bigserial PRIMARY KEY,
  slug                text        NOT NULL UNIQUE,
  name                text        NOT NULL,
  cuisine             text,
  neighborhood        text,
  -- IANA zone. All slot arithmetic happens in the restaurant's local calendar
  -- and is stored as absolute timestamptz; see domain/time.ts.
  timezone            text        NOT NULL,
  -- Service window expressed in restaurant-local wall clock.
  opens_at            time        NOT NULL,
  -- Latest start time we will sell. Kept separate from closing time on purpose:
  -- a 20:45 seating legitimately runs past a 22:00 close.
  last_seating_at     time        NOT NULL,
  slot_interval_minutes int       NOT NULL DEFAULT 15 CHECK (slot_interval_minutes > 0),
  max_party_size      int         NOT NULL DEFAULT 12 CHECK (max_party_size > 0),
  -- How many physical tables may be joined into one seating.
  max_tables_per_seating int      NOT NULL DEFAULT 3 CHECK (max_tables_per_seating >= 1),
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Seating duration is policy, not a constant: it lives as data so a restaurant
-- can be tuned without a deploy (architecture doc §4, "policies as data").
CREATE TABLE seating_rules (
  id              bigserial PRIMARY KEY,
  restaurant_id   bigint NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  min_party_size  int    NOT NULL CHECK (min_party_size >= 1),
  max_party_size  int    NOT NULL,
  duration_minutes int   NOT NULL CHECK (duration_minutes > 0),
  CHECK (max_party_size >= min_party_size),
  -- No two rules for the same restaurant may cover the same party size.
  EXCLUDE USING gist (
    restaurant_id WITH =,
    (int4range(min_party_size, max_party_size, '[]')) WITH &&
  )
);

CREATE TABLE restaurant_tables (
  id            bigserial PRIMARY KEY,
  restaurant_id bigint NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  code          text   NOT NULL,
  capacity      int    NOT NULL CHECK (capacity > 0),
  -- Joining two 2-tops yields 4 seats; joining three yields 6 but costs a seat
  -- to the join in some rooms. Modeled per table so it is tunable data.
  seats_lost_when_combined int NOT NULL DEFAULT 0 CHECK (seats_lost_when_combined >= 0),
  section       text,
  UNIQUE (restaurant_id, code)
);

CREATE INDEX restaurant_tables_restaurant_idx ON restaurant_tables (restaurant_id);

-- Undirected adjacency: "these two tables can physically be pushed together".
CREATE TABLE table_adjacencies (
  restaurant_id bigint NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  table_a_id    bigint NOT NULL REFERENCES restaurant_tables(id) ON DELETE CASCADE,
  table_b_id    bigint NOT NULL REFERENCES restaurant_tables(id) ON DELETE CASCADE,
  PRIMARY KEY (table_a_id, table_b_id),
  -- Store each pair once, canonically ordered, so the graph cannot disagree
  -- with itself.
  CHECK (table_a_id < table_b_id)
);

CREATE INDEX table_adjacencies_restaurant_idx ON table_adjacencies (restaurant_id);

-- ---------------------------------------------------------------------------
-- Reservations
-- ---------------------------------------------------------------------------
CREATE TYPE reservation_status AS ENUM ('confirmed', 'cancelled');
CREATE TYPE reservation_origin AS ENUM ('diner', 'waitlist_promotion', 'host_walk_in');

CREATE TABLE reservations (
  id             bigserial PRIMARY KEY,
  public_id      uuid        NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  restaurant_id  bigint      NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  party_size     int         NOT NULL CHECK (party_size > 0),
  starts_at      timestamptz NOT NULL,
  ends_at        timestamptz NOT NULL,
  status         reservation_status NOT NULL DEFAULT 'confirmed',
  origin         reservation_origin NOT NULL DEFAULT 'diner',
  -- No auth in this slice: the client generates a stable diner key and keeps it
  -- in local storage. Everything that would key off a user id keys off this.
  diner_key      text        NOT NULL,
  guest_name     text        NOT NULL,
  guest_phone    text,
  notes          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  cancelled_at   timestamptz,
  CHECK (ends_at > starts_at),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);

CREATE INDEX reservations_restaurant_window_idx
  ON reservations (restaurant_id, starts_at)
  WHERE status = 'confirmed';

CREATE INDEX reservations_diner_idx ON reservations (diner_key, starts_at DESC);

-- One confirmed reservation per diner per overlapping window, per restaurant:
-- stops the "two tabs, two different idempotency keys" double-submit that
-- idempotency keys alone cannot catch (architecture doc §3, F3).
CREATE TABLE diner_reservation_windows (
  reservation_id bigint      NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  diner_key      text        NOT NULL,
  during         tstzrange   NOT NULL,
  PRIMARY KEY (reservation_id),
  -- Named on purpose: the waitlist promoter distinguishes "this diner is
  -- already booked" from "a table was taken" by constraint name, not by
  -- SQLSTATE alone (server/src/domain/waitlist.ts).
  CONSTRAINT diner_reservation_windows_no_overlap
    EXCLUDE USING gist (diner_key WITH =, during WITH &&)
);

-- ---------------------------------------------------------------------------
-- THE constraint: a physical table cannot be occupied twice at the same time.
-- ---------------------------------------------------------------------------
CREATE TABLE table_occupations (
  id             bigserial PRIMARY KEY,
  restaurant_id  bigint      NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  table_id       bigint      NOT NULL REFERENCES restaurant_tables(id) ON DELETE CASCADE,
  reservation_id bigint      NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  -- Half-open range: a 20:00–21:30 seating does not collide with 21:30–23:00.
  during         tstzrange   NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT table_occupations_no_overlap
    EXCLUDE USING gist (table_id WITH =, during WITH &&)
);

-- A seating on a combined table (2+2) is several rows inserted in ONE
-- transaction: all of them commit, or none do.
CREATE INDEX table_occupations_reservation_idx ON table_occupations (reservation_id);
CREATE INDEX table_occupations_restaurant_during_idx
  ON table_occupations USING gist (restaurant_id, during);

-- ---------------------------------------------------------------------------
-- Idempotency
-- ---------------------------------------------------------------------------
-- The key row is written inside the booking transaction. A concurrent retry
-- carrying the same key blocks on this unique index until the first attempt
-- commits or aborts, then reads the stored response. No duplicate can slip
-- between the check and the write, because there is no gap.
CREATE TABLE idempotency_keys (
  diner_key       text        NOT NULL,
  idempotency_key text        NOT NULL,
  -- Hash of the request body. A key reused with a different payload is a client
  -- bug, and we surface it rather than silently returning the wrong booking.
  request_fingerprint text    NOT NULL,
  response_status int,
  response_body   jsonb,
  reservation_id  bigint      REFERENCES reservations(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (diner_key, idempotency_key)
);

CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);

-- ---------------------------------------------------------------------------
-- Waitlist
-- ---------------------------------------------------------------------------
CREATE TYPE waitlist_status AS ENUM ('waiting', 'promoted', 'cancelled', 'expired');

CREATE TABLE waitlist_entries (
  id             bigserial PRIMARY KEY,
  public_id      uuid        NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  restaurant_id  bigint      NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  party_size     int         NOT NULL CHECK (party_size > 0),
  -- The diner states a window they would accept, not a single instant —
  -- otherwise a cancellation at 20:15 helps nobody who asked for 20:00.
  window_start   timestamptz NOT NULL,
  window_end     timestamptz NOT NULL,
  status         waitlist_status NOT NULL DEFAULT 'waiting',
  diner_key      text        NOT NULL,
  guest_name     text        NOT NULL,
  guest_phone    text,
  promoted_reservation_id bigint REFERENCES reservations(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  promoted_at    timestamptz,
  cancelled_at   timestamptz,
  CHECK (window_end > window_start)
);

-- Promotion order = arrival order. Partial index keeps the hot "who is next"
-- scan over waiting entries only.
CREATE INDEX waitlist_waiting_idx
  ON waitlist_entries (restaurant_id, created_at)
  WHERE status = 'waiting';

-- ---------------------------------------------------------------------------
-- Transactional outbox
-- ---------------------------------------------------------------------------
-- Written in the same transaction as the state change it describes, so an event
-- can never be lost or invented. In production a relay drains this into the
-- cache invalidator, the host-tablet realtime gateway and notifications
-- (architecture doc §1.4). Here it is drained by nothing — the seam is the point.
CREATE TABLE outbox_events (
  id             bigserial PRIMARY KEY,
  restaurant_id  bigint      NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  event_type     text        NOT NULL,
  payload        jsonb       NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz
);

CREATE INDEX outbox_unpublished_idx ON outbox_events (id) WHERE published_at IS NULL;
