import type { DayOption } from '../lib/dates';

export function PartySizePicker({
  value,
  max,
  onChange,
}: {
  value: number;
  max: number;
  onChange: (size: number) => void;
}) {
  const sizes = Array.from({ length: Math.min(max, 10) }, (_, i) => i + 1);
  return (
    <div>
      <span className="label" id="party-label">
        Party size
      </span>
      <div className="party" role="radiogroup" aria-labelledby="party-label">
        {sizes.map((size) => (
          <button
            key={size}
            type="button"
            role="radio"
            aria-checked={size === value}
            className={`party__chip${size === value ? ' is-selected' : ''}`}
            onClick={() => onChange(size)}
          >
            {size}
          </button>
        ))}
      </div>
      <p className="party__note">
        {max > 10
          ? `Parties of ${max} welcome — for more than 10, call the restaurant directly.`
          : `Largest table combination seats ${max}. For more, call the restaurant directly.`}
      </p>
    </div>
  );
}

export function DatePicker({
  days,
  value,
  onChange,
}: {
  days: DayOption[];
  value: string;
  onChange: (date: string) => void;
}) {
  return (
    <div>
      <span className="label" id="date-label">
        Date
      </span>
      <div className="dates" role="radiogroup" aria-labelledby="date-label">
        {days.map((day) => (
          <button
            key={day.date}
            type="button"
            role="radio"
            aria-checked={day.date === value}
            className={`date${day.date === value ? ' is-selected' : ''}`}
            onClick={() => onChange(day.date)}
          >
            <span className="date__weekday">
              {day.isToday ? 'Today' : day.isTomorrow ? 'Tmrw' : day.weekday}
            </span>
            <span className="date__number">{day.dayNumber}</span>
            <span className="date__month">{day.month}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
