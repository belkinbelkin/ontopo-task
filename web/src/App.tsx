import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  api,
  type Availability,
  type Reservation,
  type RestaurantSummary,
  type Slot,
  type WaitlistEntry,
} from './lib/api';
import { formatDuration, longDate, upcomingDays } from './lib/dates';
import { DatePicker, PartySizePicker } from './components/Controls';
import { SlotGrid } from './components/SlotGrid';
import { BookingSheet } from './components/BookingSheet';
import { WaitlistSheet } from './components/WaitlistSheet';
import { MyBookings } from './components/MyBookings';
import { Toasts, useToasts } from './components/Toasts';
import { AlertIcon, BellIcon, ClockIcon } from './components/icons';

/** Single-restaurant demo. The slug is the only thing that pins it to one. */
const RESTAURANT_SLUG = 'the-blue-door';
const DAYS_AHEAD = 14;

type Load<T> =
  | { state: 'loading' }
  | { state: 'ready'; data: T }
  | { state: 'error'; error: ApiError };

export default function App() {
  const { toasts, push } = useToasts();

  const [restaurant, setRestaurant] = useState<Load<RestaurantSummary>>({ state: 'loading' });
  const [partySize, setPartySize] = useState(2);
  const [date, setDate] = useState<string | null>(null);
  const [availability, setAvailability] = useState<Load<Availability>>({ state: 'loading' });

  /**
   * The seating duration is captured when the slot is picked, not read from
   * `availability` while the sheet is open. Reading it live unmounted the sheet
   * the moment a post-booking availability refresh flipped the state back to
   * "loading" — which wiped the confirmation screen the diner had just earned.
   */
  const [booking, setBooking] = useState<{ slot: Slot; seatingMinutes: number } | null>(
    null,
  );
  const [waitlistFor, setWaitlistFor] = useState<string | null>(null);

  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [waitlistEntries, setWaitlistEntries] = useState<WaitlistEntry[]>([]);

  // ---- restaurant -------------------------------------------------------
  const loadRestaurant = useCallback(async () => {
    setRestaurant({ state: 'loading' });
    try {
      const data = await api.restaurant(RESTAURANT_SLUG);
      setRestaurant({ state: 'ready', data });
      setDate((current) => current ?? todayFor(data.timezone));
    } catch (error) {
      setRestaurant({
        state: 'error',
        error: error instanceof ApiError ? error : new ApiError(0, 'UNKNOWN', 'Unknown error'),
      });
    }
  }, []);

  useEffect(() => {
    void loadRestaurant();
  }, [loadRestaurant]);

  // ---- availability -----------------------------------------------------
  // Every change of date or party size is a new question. Older in-flight
  // answers are aborted so a slow response cannot overwrite a newer one.
  const requestRef = useRef(0);

  const loadAvailability = useCallback(async () => {
    if (restaurant.state !== 'ready' || !date) return;
    const token = ++requestRef.current;
    setAvailability({ state: 'loading' });
    try {
      const data = await api.availability(RESTAURANT_SLUG, date, partySize);
      if (token !== requestRef.current) return;
      setAvailability({ state: 'ready', data });
    } catch (error) {
      if (token !== requestRef.current) return;
      setAvailability({
        state: 'error',
        error: error instanceof ApiError ? error : new ApiError(0, 'UNKNOWN', 'Unknown error'),
      });
    }
  }, [restaurant.state, date, partySize]);

  useEffect(() => {
    void loadAvailability();
  }, [loadAvailability]);

  // ---- the diner's own bookings ----------------------------------------
  const refreshMine = useCallback(async () => {
    try {
      setReservations(await api.myReservations());
    } catch {
      // Non-critical: the booking flow works without this list.
    }
  }, []);

  useEffect(() => {
    void refreshMine();
  }, [refreshMine]);

  // A waitlist entry becomes a real booking without the diner doing anything,
  // so poll the ones we are waiting on. At scale this is a push over the
  // realtime gateway; polling a handful of entries is the honest demo version.
  useEffect(() => {
    const waiting = waitlistEntries.filter((entry) => entry.status === 'waiting');
    if (waiting.length === 0) return;
    const timer = setInterval(async () => {
      const updated = await Promise.all(
        waitlistEntries.map((entry) =>
          entry.status === 'waiting'
            ? api.waitlistEntry(entry.publicId).catch(() => entry)
            : Promise.resolve(entry),
        ),
      );
      const newlyPromoted = updated.find(
        (entry, index) =>
          entry.status === 'promoted' && waitlistEntries[index]?.status === 'waiting',
      );
      setWaitlistEntries(updated);
      if (newlyPromoted) {
        push('good', 'A table opened up — we booked it in your name.');
        void refreshMine();
        void loadAvailability();
      }
    }, 4000);
    return () => clearInterval(timer);
  }, [waitlistEntries, push, refreshMine, loadAvailability]);

  const days = useMemo(
    () =>
      restaurant.state === 'ready'
        ? upcomingDays(restaurant.data.timezone, DAYS_AHEAD)
        : [],
    [restaurant],
  );

  const maxParty = restaurant.state === 'ready' ? restaurant.data.maxPartySize : 10;

  // ---- render -----------------------------------------------------------
  if (restaurant.state === 'error') {
    return (
      <div className="app">
        <TopBar />
        <main className="shell" style={{ paddingTop: 'var(--s9)' }}>
          <div className="state state--error">
            <div className="state__glyph">
              <AlertIcon size={20} />
            </div>
            <h2 className="state__title">We can’t load the restaurant</h2>
            <p className="state__body">
              {restaurant.error.code === 'NETWORK_ERROR'
                ? 'The booking service is not responding. If you are running this locally, check that the API is up on port 4000.'
                : restaurant.error.message}
            </p>
            <div className="state__actions">
              <button type="button" className="btn btn--primary" onClick={() => void loadRestaurant()}>
                Try again
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  const seatingMinutes =
    availability.state === 'ready' ? availability.data.seatingDurationMinutes : null;

  return (
    <div className="app">
      <TopBar />

      <main className="shell">
        <header className="hero">
          <p className="hero__eyebrow">Tonight in Tel Aviv</p>
          <h1 className="hero__title">
            {restaurant.state === 'ready' ? restaurant.data.name : 'Loading…'}
          </h1>
          {restaurant.state === 'ready' && (
            <div className="hero__meta">
              <span>{restaurant.data.cuisine}</span>
              <i className="hero__dot" />
              <span>{restaurant.data.neighborhood}</span>
              <i className="hero__dot" />
              <span>
                Seatings {restaurant.data.opensAt}–{restaurant.data.lastSeatingAt}
              </span>
              <i className="hero__dot" />
              <span>{restaurant.data.tables.length} tables</span>
            </div>
          )}
        </header>

        <div className="card">
          <div className="card__section" style={{ display: 'grid', gap: 'var(--s6)' }}>
            <PartySizePicker value={partySize} max={maxParty} onChange={setPartySize} />
            {date && <DatePicker days={days} value={date} onChange={setDate} />}
          </div>

          <div className="card__section">
            <div className="slots__header">
              <h2 className="slots__title">{date ? longDate(date) : ' '}</h2>
              {seatingMinutes && (
                <p className="slots__hint">
                  <ClockIcon size={13} />{' '}
                  <span style={{ verticalAlign: 'middle' }}>
                    Tables for {partySize} are yours for {formatDuration(seatingMinutes)}
                  </span>
                </p>
              )}
            </div>

            {availability.state === 'error' ? (
              <div className="state state--error">
                <div className="state__glyph">
                  <AlertIcon size={20} />
                </div>
                <h3 className="state__title">We couldn’t check availability</h3>
                <p className="state__body">{availability.error.message}</p>
                <div className="state__actions">
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={() => void loadAvailability()}
                  >
                    Try again
                  </button>
                </div>
              </div>
            ) : (
              <>
                <SlotGrid
                  slots={availability.state === 'ready' ? availability.data.slots : []}
                  loading={availability.state === 'loading'}
                  onPick={(slot) =>
                    setBooking({
                      slot,
                      seatingMinutes:
                        availability.state === 'ready'
                          ? availability.data.seatingDurationMinutes
                          : 90,
                    })
                  }
                />
                {availability.state === 'ready' &&
                  availability.data.slots.length > 0 &&
                  availability.data.slots.every((slot) => !slot.available) &&
                  availability.data.slots.some((slot) => slot.reason !== 'past') && (
                    <div className="state__actions" style={{ marginTop: 'var(--s5)' }}>
                      <button
                        type="button"
                        className="btn btn--primary"
                        onClick={() =>
                          setWaitlistFor(
                            availability.data.slots.find((s) => s.reason !== 'past')?.startsAt ??
                              availability.data.slots[0]!.startsAt,
                          )
                        }
                      >
                        <BellIcon size={16} /> Join the waitlist
                      </button>
                    </div>
                  )}
              </>
            )}
          </div>
        </div>

        <MyBookings
          reservations={reservations}
          waitlist={waitlistEntries}
          timezone={restaurant.state === 'ready' ? restaurant.data.timezone : 'UTC'}
          onChanged={(message) => {
            if (message) push('good', message);
            void refreshMine();
            void loadAvailability();
          }}
          onError={(message) => push('bad', message)}
        />

        <footer className="foot">
          <p>
            Demo build — one restaurant, seeded data, no accounts or payments. Double-booking
            is prevented by a PostgreSQL exclusion constraint, not by this interface.
          </p>
        </footer>
      </main>

      {booking && restaurant.state === 'ready' && date && (
        <BookingSheet
          restaurant={restaurant.data}
          slot={booking.slot}
          partySize={partySize}
          date={date}
          seatingMinutes={booking.seatingMinutes}
          onClose={() => {
            setBooking(null);
            void loadAvailability();
          }}
          onBooked={() => {
            void refreshMine();
            void loadAvailability();
          }}
          onJoinWaitlist={(startsAt) => {
            setBooking(null);
            setWaitlistFor(startsAt);
          }}
        />
      )}

      {waitlistFor && restaurant.state === 'ready' && date && (
        <WaitlistSheet
          restaurant={restaurant.data}
          partySize={partySize}
          date={date}
          desiredStartsAt={waitlistFor}
          onClose={() => setWaitlistFor(null)}
          onJoined={(entry) => setWaitlistEntries((current) => [...current, entry])}
        />
      )}

      <Toasts toasts={toasts} />
    </div>
  );
}

function TopBar() {
  return (
    <div className="topbar">
      <div className="shell topbar__inner">
        <span className="wordmark">
          ontopo<i className="wordmark__dot" />
        </span>
        <span style={{ fontSize: 13, color: 'var(--ink-faint)' }}>Tel Aviv</span>
      </div>
    </div>
  );
}

function todayFor(timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}
