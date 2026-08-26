import { useState } from 'react';
import {
  ApiError,
  api,
  newIdempotencyKey,
  type Alternative,
  type Reservation,
  type RestaurantSummary,
  type Slot,
} from '../lib/api';
import { formatDuration, longDate, timeIn } from '../lib/dates';
import { useDialogBehaviour } from './Toasts';
import { AlertIcon, BellIcon, CheckIcon, ClockIcon, TableIcon, XIcon } from './icons';

type Step =
  | { name: 'form' }
  | { name: 'submitting' }
  | { name: 'confirmed'; reservation: Reservation }
  /** The slot went in the moment they clicked. A designed screen, not an error. */
  | { name: 'taken'; requestedTime: string; alternatives: Alternative[] }
  | { name: 'duplicate'; message: string }
  /** 503: the database is under contention. Retryable, same idempotency key. */
  | { name: 'demand' }
  | { name: 'failed'; error: ApiError };

interface Props {
  restaurant: RestaurantSummary;
  slot: Slot;
  partySize: number;
  date: string;
  seatingMinutes: number;
  onClose: () => void;
  onBooked: (reservation: Reservation) => void;
  onJoinWaitlist: (startsAt: string) => void;
}

const NAME_KEY = 'ontopo.guestName';
const PHONE_KEY = 'ontopo.guestPhone';

export function BookingSheet({
  restaurant,
  slot,
  partySize,
  date,
  seatingMinutes,
  onClose,
  onBooked,
  onJoinWaitlist,
}: Props) {
  const dialogRef = useDialogBehaviour(onClose);

  const [step, setStep] = useState<Step>({ name: 'form' });
  const [name, setName] = useState(() => localStorage.getItem(NAME_KEY) ?? '');
  const [phone, setPhone] = useState(() => localStorage.getItem(PHONE_KEY) ?? '');
  const [nameError, setNameError] = useState<string | null>(null);
  const [target, setTarget] = useState<{ startsAt: string; time: string }>({
    startsAt: slot.startsAt,
    time: slot.time,
  });

  /**
   * One key per booking attempt, kept across retries of that attempt. This is
   * the whole reason a failed-then-retried request cannot double-book: the
   * server recognises the key and replays its original answer.
   */
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);

  async function submit(startsAt: string, time: string, key = idempotencyKey) {
    const trimmed = name.trim();
    if (!trimmed) {
      setNameError('We need a name for the table.');
      return;
    }
    setNameError(null);
    localStorage.setItem(NAME_KEY, trimmed);
    localStorage.setItem(PHONE_KEY, phone.trim());
    setTarget({ startsAt, time });
    setStep({ name: 'submitting' });

    try {
      const reservation = await api.reserve(
        restaurant.slug,
        {
          partySize,
          startsAt,
          guestName: trimmed,
          ...(phone.trim() ? { guestPhone: phone.trim() } : {}),
        },
        key,
      );
      setStep({ name: 'confirmed', reservation });
      onBooked(reservation);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;

      if (error.code === 'SLOT_UNAVAILABLE') {
        setStep({
          name: 'taken',
          requestedTime: (error.details.requestedTime as string) ?? time,
          alternatives: error.alternatives,
        });
      } else if (error.code === 'DUPLICATE_RESERVATION') {
        setStep({ name: 'duplicate', message: error.message });
      } else if (error.code === 'HIGH_DEMAND') {
        setStep({ name: 'demand' });
      } else {
        setStep({ name: 'failed', error });
      }
    }
  }

  /** A different time is a different booking, so it gets a fresh key. */
  function tryAlternative(alternative: Alternative) {
    const key = newIdempotencyKey();
    setIdempotencyKey(key);
    void submit(alternative.startsAt, alternative.time, key);
  }

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="booking-title"
        ref={dialogRef}
      >
        <div className="sheet__grabber" />

        {step.name === 'confirmed' ? (
          <Confirmed
            reservation={step.reservation}
            restaurant={restaurant}
            onClose={onClose}
          />
        ) : (
          <>
            <header className="sheet__head">
              <h2 className="sheet__title" id="booking-title">
                {step.name === 'taken' ? 'That table just went' : 'Confirm your table'}
              </h2>
              <p className="sheet__sub">
                {restaurant.name} · {longDate(date)}
              </p>
            </header>

            {step.name === 'taken' ? (
              <SlotTaken
                requestedTime={step.requestedTime}
                alternatives={step.alternatives}
                restaurantTimezone={restaurant.timezone}
                onPick={tryAlternative}
                onJoinWaitlist={() => onJoinWaitlist(target.startsAt)}
                onClose={onClose}
              />
            ) : (
              <>
                <div className="sheet__body">
                  <div className="summary">
                    <div className="summary__row">
                      <span className="summary__key">Time</span>
                      <span className="summary__value">{target.time}</span>
                    </div>
                    <div className="summary__row">
                      <span className="summary__key">Party</span>
                      <span className="summary__value">
                        {partySize} {partySize === 1 ? 'guest' : 'guests'}
                      </span>
                    </div>
                    <div className="summary__row">
                      <span className="summary__key">Table is yours for</span>
                      <span className="summary__value">{formatDuration(seatingMinutes)}</span>
                    </div>
                  </div>

                  {slot.optionsRemaining === 1 && step.name === 'form' && (
                    <div className="notice notice--warn">
                      <span className="notice__icon">
                        <AlertIcon size={16} />
                      </span>
                      <span>
                        This is the last table at {target.time}. Someone else may be booking
                        it right now.
                      </span>
                    </div>
                  )}

                  {step.name === 'duplicate' && (
                    <div className="notice notice--warn">
                      <span className="notice__icon">
                        <AlertIcon size={16} />
                      </span>
                      <span>{step.message} Check “Your bookings” below.</span>
                    </div>
                  )}

                  {step.name === 'demand' && (
                    <div className="notice notice--warn">
                      <span className="notice__icon">
                        <ClockIcon size={16} />
                      </span>
                      <span>
                        This restaurant is booking up fast right now. Nothing was charged and
                        nothing was booked — try again in a moment.
                      </span>
                    </div>
                  )}

                  {step.name === 'failed' && (
                    <div className="notice notice--error">
                      <span className="notice__icon">
                        <AlertIcon size={16} />
                      </span>
                      <span>
                        {step.error.message}
                        {step.error.retryable &&
                          ' Retrying is safe — it cannot create a second booking.'}
                      </span>
                    </div>
                  )}

                  <div className="field">
                    <label className="field__label" htmlFor="guest-name">
                      Name on the booking
                    </label>
                    <input
                      id="guest-name"
                      className="field__input"
                      data-autofocus
                      value={name}
                      autoComplete="name"
                      placeholder="e.g. Noa Barkai"
                      onChange={(e) => {
                        setName(e.target.value);
                        if (nameError) setNameError(null);
                      }}
                      aria-invalid={nameError ? true : undefined}
                      aria-describedby={nameError ? 'guest-name-error' : undefined}
                    />
                    {nameError && (
                      <span className="field__error" id="guest-name-error" role="alert">
                        {nameError}
                      </span>
                    )}
                  </div>

                  <div className="field">
                    <label className="field__label" htmlFor="guest-phone">
                      Phone <span style={{ color: 'var(--ink-faint)' }}>(optional)</span>
                    </label>
                    <input
                      id="guest-phone"
                      className="field__input"
                      value={phone}
                      type="tel"
                      autoComplete="tel"
                      placeholder="So the restaurant can reach you"
                      onChange={(e) => setPhone(e.target.value)}
                    />
                  </div>
                </div>

                <div className="sheet__foot">
                  <button
                    type="button"
                    className="btn btn--primary btn--lg btn--block"
                    disabled={step.name === 'submitting'}
                    onClick={() => void submit(target.startsAt, target.time)}
                  >
                    {step.name === 'submitting' ? (
                      <>
                        <span className="spinner" /> Securing your table…
                      </>
                    ) : step.name === 'form' ? (
                      `Book ${target.time}`
                    ) : (
                      'Try again'
                    )}
                  </button>
                  <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>
                    Cancel
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * "What the user sees when the slot is taken at the exact moment they clicked."
 *
 * The requested time is struck through so the diner can see what happened
 * rather than being told, and the alternatives come from the same fresh read
 * that just rejected the booking — so they are real, not a guess.
 */
function SlotTaken({
  requestedTime,
  alternatives,
  restaurantTimezone,
  onPick,
  onJoinWaitlist,
  onClose,
}: {
  requestedTime: string;
  alternatives: Alternative[];
  restaurantTimezone: string;
  onPick: (alternative: Alternative) => void;
  onJoinWaitlist: () => void;
  onClose: () => void;
}) {
  return (
    <>
      <div className="sheet__body">
        <div className="notice notice--warn">
          <span className="notice__icon">
            <XIcon size={16} />
          </span>
          <span>
            <strong className="struck">{requestedTime}</strong> was booked by someone else
            while you were filling in your details. Nothing was reserved for you.
          </span>
        </div>

        {alternatives.length > 0 ? (
          <div>
            <span className="label">Free right now, same evening</span>
            <div className="alts">
              {alternatives.map((alternative) => (
                <button
                  key={alternative.startsAt}
                  type="button"
                  className="alt"
                  onClick={() => onPick(alternative)}
                >
                  <span className="alt__time">
                    {alternative.time || timeIn(alternative.startsAt, restaurantTimezone)}
                  </span>
                  <span className="alt__delta">
                    {alternative.minutesAway > 0 ? '+' : ''}
                    {alternative.minutesAway} min
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="notice notice--info">
            <span className="notice__icon">
              <ClockIcon size={16} />
            </span>
            <span>
              Nothing else is free within two hours of {requestedTime}. The waitlist is the
              best route — cancellations happen constantly on busy evenings.
            </span>
          </div>
        )}
      </div>

      <div className="sheet__foot">
        <button type="button" className="btn btn--primary btn--lg btn--block" onClick={onJoinWaitlist}>
          <BellIcon size={16} /> Join the waitlist for {requestedTime}
        </button>
        <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>
          Back to all times
        </button>
      </div>
    </>
  );
}

function Confirmed({
  reservation,
  restaurant,
  onClose,
}: {
  reservation: Reservation;
  restaurant: RestaurantSummary;
  onClose: () => void;
}) {
  const tableLabel =
    reservation.tables.length > 1
      ? `${reservation.tables.join(' + ')} combined`
      : (reservation.tables[0] ?? 'Assigned on arrival');

  return (
    <>
      <div className="confirm">
        <div className="confirm__seal">
          <CheckIcon size={26} />
        </div>
        <h2 className="confirm__title" id="booking-title">
          Your table is booked
        </h2>
        <p className="confirm__sub">
          Confirmed for {reservation.guestName}. We look forward to seeing you.
        </p>

        <div className="ticket">
          <div className="ticket__top">
            <span className="ticket__name">{reservation.restaurantName}</span>
            <span className="ticket__code">#{reservation.publicId.slice(0, 8)}</span>
          </div>
          <div className="ticket__grid">
            <div className="ticket__cell">
              <div className="ticket__key">Date</div>
              <div className="ticket__value">
                {longDate(
                  new Intl.DateTimeFormat('en-CA', {
                    timeZone: restaurant.timezone,
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                  }).format(new Date(reservation.startsAt)),
                )}
              </div>
            </div>
            <div className="ticket__cell">
              <div className="ticket__key">Time</div>
              <div className="ticket__value">{reservation.time}</div>
            </div>
            <div className="ticket__cell">
              <div className="ticket__key">Party</div>
              <div className="ticket__value">
                {reservation.partySize} {reservation.partySize === 1 ? 'guest' : 'guests'}
              </div>
            </div>
            <div className="ticket__cell">
              <div className="ticket__key">Table</div>
              <div className="ticket__value">{tableLabel}</div>
            </div>
          </div>
        </div>

        <p
          style={{
            marginTop: 'var(--s4)',
            fontSize: 13,
            color: 'var(--ink-faint)',
            display: 'inline-flex',
            gap: 6,
            alignItems: 'center',
          }}
        >
          <TableIcon size={14} />
          The table is yours for {formatDuration(reservation.seatingDurationMinutes)}, until{' '}
          {timeIn(reservation.endsAt, restaurant.timezone)}.
        </p>
      </div>

      <div className="sheet__foot">
        <button
          type="button"
          className="btn btn--primary btn--lg btn--block"
          data-autofocus
          onClick={onClose}
        >
          Done
        </button>
      </div>
    </>
  );
}
