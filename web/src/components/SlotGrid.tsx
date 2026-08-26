import type { Slot } from '../lib/api';
import { AlertIcon, MoonIcon } from './icons';

interface Props {
  slots: Slot[];
  loading: boolean;
  onPick: (slot: Slot) => void;
}

/**
 * The heart of the screen.
 *
 * Unavailable times are shown, struck through, rather than hidden. Hiding them
 * makes a busy Friday look like a quiet one and leaves the diner wondering
 * whether the restaurant is even open — showing them communicates scarcity
 * honestly and makes the remaining times feel earned.
 */
export function SlotGrid({ slots, loading, onPick }: Props) {
  if (loading) return <SlotSkeleton />;

  const bookable = slots.filter((slot) => slot.available);
  const past = slots.filter((slot) => slot.reason === 'past');

  if (slots.length === 0) return null;

  if (bookable.length === 0) {
    return (
      <div className="state" role="status">
        <div className="state__glyph">
          {past.length === slots.length ? <MoonIcon size={20} /> : <AlertIcon size={20} />}
        </div>
        <h3 className="state__title">
          {past.length === slots.length
            ? 'Service has finished for today'
            : 'Fully committed at every time'}
        </h3>
        <p className="state__body">
          {past.length === slots.length
            ? 'Tonight’s last seating has already started. Try tomorrow — the evening is wide open.'
            : 'Every table is spoken for on this date, for this party size. Join the waitlist and we will hold the first table that opens up, or try another evening.'}
        </p>
      </div>
    );
  }

  return (
    <>
      <div className="slots__grid" role="list">
        {slots.map((slot) => {
          const scarce = slot.available && slot.optionsRemaining === 1;
          const className = [
            'slot',
            scarce ? 'slot--scarce' : '',
            !slot.available && slot.reason === 'past' ? 'slot--past' : '',
            !slot.available && slot.reason !== 'past' ? 'slot--taken' : '',
          ]
            .filter(Boolean)
            .join(' ');

          return (
            <button
              key={slot.startsAt}
              role="listitem"
              type="button"
              className={className}
              disabled={!slot.available}
              onClick={() => onPick(slot)}
              aria-label={
                slot.available
                  ? `Book ${slot.time}${scarce ? ', last table available' : ''}`
                  : `${slot.time} — ${slot.reason === 'past' ? 'already passed' : 'fully booked'}`
              }
            >
              <span className="slot__time">{slot.time}</span>
              {scarce && <span className="slot__flag">Last table</span>}
            </button>
          );
        })}
      </div>

      <div className="slots__legend" aria-hidden="true">
        <span>
          <i className="legend__swatch" /> Available
        </span>
        <span>
          <i className="legend__swatch legend__swatch--scarce" /> Last table
        </span>
        <span>
          <i className="legend__swatch legend__swatch--taken" /> Fully booked
        </span>
      </div>
    </>
  );
}

/**
 * A skeleton of the real grid, not a spinner: the layout does not jump when the
 * data lands, and the shape tells you what is coming.
 */
function SlotSkeleton() {
  return (
    <>
      <div className="slots__grid" aria-hidden="true">
        {Array.from({ length: 12 }, (_, i) => (
          <div
            key={i}
            className="skeleton skeleton--slot"
            style={{ animationDelay: `${i * 45}ms` }}
          />
        ))}
      </div>
      <span className="sr-only" role="status">
        Checking which tables are free…
      </span>
    </>
  );
}
