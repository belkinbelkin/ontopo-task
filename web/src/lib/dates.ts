/**
 * All dates are handled in the *restaurant's* timezone, never the browser's.
 * A diner booking Tel Aviv from London still picks Tel Aviv evenings.
 */

export function todayIn(timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export interface DayOption {
  date: string;
  weekday: string;
  dayNumber: string;
  month: string;
  isToday: boolean;
  isTomorrow: boolean;
}

export function upcomingDays(timezone: string, count: number): DayOption[] {
  const today = todayIn(timezone);
  return Array.from({ length: count }, (_, index) => {
    const date = addDays(today, index);
    const parsed = new Date(`${date}T12:00:00Z`);
    return {
      date,
      weekday: new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'UTC' }).format(parsed),
      dayNumber: new Intl.DateTimeFormat('en-GB', { day: 'numeric', timeZone: 'UTC' }).format(parsed),
      month: new Intl.DateTimeFormat('en-GB', { month: 'short', timeZone: 'UTC' }).format(parsed),
      isToday: index === 0,
      isTomorrow: index === 1,
    };
  });
}

export function longDate(isoDate: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(`${isoDate}T12:00:00Z`));
}

export function timeIn(isoInstant: string, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: timezone,
  }).format(new Date(isoInstant));
}

export function dateIn(isoInstant: string, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: timezone,
  }).format(new Date(isoInstant));
}

export function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  if (rest === 0) return hours === 1 ? '1 hour' : `${hours} hours`;
  return `${hours}h ${rest}m`;
}
