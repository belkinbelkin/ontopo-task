import { useState } from 'react';
import { ApiError, api, type RestaurantSummary, type WaitlistEntry } from '../lib/api';
import { longDate, timeIn } from '../lib/dates';
import { useDialogBehaviour } from './Toasts';
import { AlertIcon, BellIcon, CheckIcon } from './icons';

interface Props {
  restaurant: RestaurantSummary;
  partySize: number;
  date: string;
  /** The time the diner actually wanted. */
  desiredStartsAt: string;
  onClose: () => void;
  onJoined: (entry: WaitlistEntry) => void;
}

/** How much later than their ideal time the diner will accept. */
const FLEXIBILITY = [
  { minutes: 30, label: '±30 min' },
  { minutes: 60, label: '±1 hour' },
  { minutes: 120, label: '±2 hours' },
];

export function WaitlistSheet({
  restaurant,
  partySize,
  date,
  desiredStartsAt,
  onClose,
  onJoined,
}: Props) {
  const dialogRef = useDialogBehaviour(onClose);
  const [name, setName] = useState(() => localStorage.getItem('ontopo.guestName') ?? '');
  const [phone, setPhone] = useState(() => localStorage.getItem('ontopo.guestPhone') ?? '');
  const [flexibility, setFlexibility] = useState(60);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joined, setJoined] = useState<WaitlistEntry | null>(null);

  const desired = new Date(desiredStartsAt);
  const windowStart = desired;
  const windowEnd = new Date(desired.getTime() + flexibility * 60_000);

  async function submit() {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('We need a name so the restaurant knows who to expect.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const entry = await api.joinWaitlist(restaurant.slug, {
        partySize,
        windowStart: windowStart.toISOString(),
        windowEnd: windowEnd.toISOString(),
        guestName: trimmed,
        ...(phone.trim() ? { guestPhone: phone.trim() } : {}),
      });
      localStorage.setItem('ontopo.guestName', trimmed);
      setJoined(entry);
      onJoined(entry);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Something went wrong.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="waitlist-title"
        ref={dialogRef}
      >
        <div className="sheet__grabber" />

        {joined ? (
          <>
            <div className="confirm">
              <div className="confirm__seal">
                <CheckIcon size={26} />
              </div>
              <h2 className="confirm__title" id="waitlist-title">
                You’re {joined.position === 1 ? 'first' : `number ${joined.position}`} in line
              </h2>
              <p className="confirm__sub">
                For {joined.partySize} {joined.partySize === 1 ? 'guest' : 'guests'} between{' '}
                {timeIn(joined.windowStart, restaurant.timezone)} and{' '}
                {timeIn(joined.windowEnd, restaurant.timezone)} on {longDate(date)}.
              </p>
              <div className="notice notice--info" style={{ marginTop: 'var(--s6)', textAlign: 'left' }}>
                <span className="notice__icon">
                  <BellIcon size={16} />
                </span>
                <span>
                  If a table opens up, we book it in your name straight away — you are not
                  racing anyone else for it. You will find it under “Your bookings”.
                </span>
              </div>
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
        ) : (
          <>
            <header className="sheet__head">
              <h2 className="sheet__title" id="waitlist-title">
                Join the waitlist
              </h2>
              <p className="sheet__sub">
                {restaurant.name} · {longDate(date)}
              </p>
            </header>

            <div className="sheet__body">
              <div className="summary">
                <div className="summary__row">
                  <span className="summary__key">Ideal time</span>
                  <span className="summary__value">
                    {timeIn(desiredStartsAt, restaurant.timezone)}
                  </span>
                </div>
                <div className="summary__row">
                  <span className="summary__key">Party</span>
                  <span className="summary__value">
                    {partySize} {partySize === 1 ? 'guest' : 'guests'}
                  </span>
                </div>
              </div>

              <div>
                <span className="label" id="flex-label">
                  How flexible are you?
                </span>
                <div className="party" role="radiogroup" aria-labelledby="flex-label">
                  {FLEXIBILITY.map((option) => (
                    <button
                      key={option.minutes}
                      type="button"
                      role="radio"
                      aria-checked={flexibility === option.minutes}
                      className={`party__chip${flexibility === option.minutes ? ' is-selected' : ''}`}
                      style={{ minWidth: 84 }}
                      onClick={() => setFlexibility(option.minutes)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <p className="party__note">
                  The wider your window, the more cancellations can reach you — we will only
                  ever book inside it.
                </p>
              </div>

              {error && (
                <div className="notice notice--error">
                  <span className="notice__icon">
                    <AlertIcon size={16} />
                  </span>
                  <span>{error}</span>
                </div>
              )}

              <div className="field">
                <label className="field__label" htmlFor="waitlist-name">
                  Name
                </label>
                <input
                  id="waitlist-name"
                  className="field__input"
                  data-autofocus
                  value={name}
                  autoComplete="name"
                  placeholder="e.g. Noa Barkai"
                  onChange={(e) => setName(e.target.value)}
                />
              </div>

              <div className="field">
                <label className="field__label" htmlFor="waitlist-phone">
                  Phone <span style={{ color: 'var(--ink-faint)' }}>(optional)</span>
                </label>
                <input
                  id="waitlist-phone"
                  className="field__input"
                  value={phone}
                  type="tel"
                  autoComplete="tel"
                  placeholder="So we can let you know"
                  onChange={(e) => setPhone(e.target.value)}
                />
              </div>
            </div>

            <div className="sheet__foot">
              <button
                type="button"
                className="btn btn--primary btn--lg btn--block"
                disabled={submitting}
                onClick={() => void submit()}
              >
                {submitting ? (
                  <>
                    <span className="spinner" /> Adding you…
                  </>
                ) : (
                  <>
                    <BellIcon size={16} /> Add me to the waitlist
                  </>
                )}
              </button>
              <button type="button" className="btn btn--ghost btn--block" onClick={onClose}>
                Not now
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
