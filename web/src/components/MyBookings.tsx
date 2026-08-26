import { useState } from 'react';
import { ApiError, api, type Reservation, type WaitlistEntry } from '../lib/api';
import { longDate } from '../lib/dates';
import { BellIcon, CheckIcon } from './icons';

interface Props {
  reservations: Reservation[];
  waitlist: WaitlistEntry[];
  timezone: string;
  onChanged: (message?: string) => void;
  onError: (message: string) => void;
}

/**
 * Everything this diner holds, keyed by the local diner key. Doubles as the
 * place a waitlist promotion shows up: when a cancellation frees a table, the
 * promoted booking simply appears here as a confirmed reservation.
 */
export function MyBookings({ reservations, waitlist, timezone, onChanged, onError }: Props) {
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const upcoming = reservations.filter((r) => r.status === 'confirmed');
  const waiting = waitlist.filter((w) => w.status === 'waiting');

  if (upcoming.length === 0 && waiting.length === 0) return null;

  async function cancel(reservation: Reservation) {
    setCancelling(reservation.publicId);
    try {
      const result = await api.cancel(reservation.publicId);
      // Demo-only: the API tells us whether the freed table went straight to
      // someone on the waitlist, which makes the mechanism visible.
      onChanged(
        result.waitlistPromotion
          ? `Table released — it went straight to ${result.waitlistPromotion.guestName}, first on the waitlist.`
          : 'Booking cancelled. The table is free again.',
      );
    } catch (error) {
      onError(error instanceof ApiError ? error.message : 'Could not cancel that booking.');
    } finally {
      setCancelling(null);
      setConfirming(null);
    }
  }

  return (
    <section className="section" aria-labelledby="bookings-title">
      <div className="section__head">
        <h2 className="section__title" id="bookings-title">
          Your bookings
        </h2>
      </div>

      <div className="bookings">
        {upcoming.map((reservation) => {
          const isConfirming = confirming === reservation.publicId;
          return (
            <div className="booking" key={reservation.publicId}>
              <div className="booking__when">
                <div className="booking__time">{reservation.time}</div>
                <div className="booking__date">
                  {new Intl.DateTimeFormat('en-GB', {
                    day: 'numeric',
                    month: 'short',
                    timeZone: timezone,
                  }).format(new Date(reservation.startsAt))}
                </div>
              </div>

              <div className="booking__main">
                <div className="booking__title">
                  {reservation.restaurantName}{' '}
                  {reservation.origin === 'waitlist_promotion' && (
                    <span className="pill pill--gold">
                      <BellIcon size={11} /> From waitlist
                    </span>
                  )}
                </div>
                <div className="booking__meta">
                  {reservation.partySize} {reservation.partySize === 1 ? 'guest' : 'guests'} ·{' '}
                  {reservation.tables.length > 1
                    ? `tables ${reservation.tables.join(' + ')}`
                    : `table ${reservation.tables[0] ?? '—'}`}{' '}
                  · {reservation.guestName}
                </div>
              </div>

              {isConfirming ? (
                <div style={{ display: 'flex', gap: 'var(--s2)' }}>
                  <button
                    type="button"
                    className="btn btn--sm btn--danger"
                    disabled={cancelling === reservation.publicId}
                    onClick={() => void cancel(reservation)}
                  >
                    {cancelling === reservation.publicId ? (
                      <>
                        <span className="spinner" /> Cancelling
                      </>
                    ) : (
                      'Yes, cancel'
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn btn--sm btn--ghost"
                    onClick={() => setConfirming(null)}
                  >
                    Keep
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => setConfirming(reservation.publicId)}
                >
                  Cancel
                </button>
              )}
            </div>
          );
        })}

        {waiting.map((entry) => (
          <div className="booking" key={entry.publicId}>
            <div className="booking__when">
              <div className="booking__time" style={{ color: 'var(--gold)' }}>
                <BellIcon size={18} />
              </div>
              <div className="booking__date">Waiting</div>
            </div>
            <div className="booking__main">
              <div className="booking__title">
                {entry.restaurantName}{' '}
                <span className="pill pill--gold">#{entry.position ?? '—'} in line</span>
              </div>
              <div className="booking__meta">
                {entry.partySize} {entry.partySize === 1 ? 'guest' : 'guests'} ·{' '}
                {entry.windowLabel} · {longDate(entry.windowStart.slice(0, 10))}
              </div>
            </div>
          </div>
        ))}

        {waitlist
          .filter((entry) => entry.status === 'promoted')
          .map((entry) => (
            <div className="booking" key={entry.publicId}>
              <div className="booking__when">
                <div className="booking__time" style={{ color: 'var(--green)' }}>
                  <CheckIcon size={18} />
                </div>
                <div className="booking__date">Got it</div>
              </div>
              <div className="booking__main">
                <div className="booking__title">
                  A table opened up at {entry.restaurantName}
                </div>
                <div className="booking__meta">
                  We booked it in your name — it is in the list above.
                </div>
              </div>
            </div>
          ))}
      </div>
    </section>
  );
}
