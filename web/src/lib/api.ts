/**
 * Thin typed client. Everything the UI knows about the server lives here, so
 * the components never touch fetch, headers or status codes directly.
 */

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '';

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------
// No auth in this slice. The browser mints a stable key on first visit; the
// server treats it as the diner's identity for reservations, cancellation
// rights and the waitlist. Swapping in real auth means replacing this function.
const DINER_KEY_STORAGE = 'ontopo.dinerKey';

export function dinerKey(): string {
  let key = localStorage.getItem(DINER_KEY_STORAGE);
  if (!key) {
    key = `diner_${crypto.randomUUID()}`;
    localStorage.setItem(DINER_KEY_STORAGE, key);
  }
  return key;
}

export function newIdempotencyKey(): string {
  return `book_${crypto.randomUUID()}`;
}

// ---------------------------------------------------------------------------
// Types (mirrors of the server's response shapes)
// ---------------------------------------------------------------------------
export interface RestaurantSummary {
  slug: string;
  name: string;
  cuisine: string | null;
  neighborhood: string | null;
  timezone: string;
  opensAt: string;
  lastSeatingAt: string;
  slotIntervalMinutes: number;
  maxPartySize: number;
  tables: Array<{ code: string; capacity: number; section: string | null }>;
  seatingRules: Array<{ minPartySize: number; maxPartySize: number; durationMinutes: number }>;
}

export interface Slot {
  time: string;
  startsAt: string;
  endsAt: string;
  available: boolean;
  optionsRemaining: number | null;
  reason?: 'past' | 'occupied';
}

export interface Availability {
  date: string;
  partySize: number;
  seatingDurationMinutes: number;
  slots: Slot[];
}

export interface Reservation {
  publicId: string;
  restaurantSlug: string;
  restaurantName: string;
  partySize: number;
  startsAt: string;
  endsAt: string;
  date?: string;
  time: string;
  status: 'confirmed' | 'cancelled';
  origin?: 'diner' | 'waitlist_promotion' | 'host_walk_in';
  guestName: string;
  guestPhone: string | null;
  tables: string[];
  seatingDurationMinutes: number;
  createdAt: string;
}

export interface Alternative {
  time: string;
  startsAt: string;
  minutesAway: number;
}

export interface WaitlistEntry {
  publicId: string;
  restaurantSlug: string;
  restaurantName: string;
  partySize: number;
  windowStart: string;
  windowEnd: string;
  windowLabel: string;
  status: 'waiting' | 'promoted' | 'cancelled' | 'expired';
  position: number | null;
  promotedReservationId: string | null;
  createdAt: string;
}

/** Every failure the UI is expected to render is one of these. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }

  get alternatives(): Alternative[] {
    return (this.details.alternatives as Alternative[] | undefined) ?? [];
  }

  /** Worth showing a "try again" button for. */
  get retryable(): boolean {
    return this.status >= 500 || this.status === 503 || this.status === 0;
  }
}

async function request<T>(
  path: string,
  init: RequestInit & { idempotencyKey?: string } = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('x-diner-key', dinerKey());
  if (init.body) headers.set('content-type', 'application/json');
  if (init.idempotencyKey) headers.set('idempotency-key', init.idempotencyKey);

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, { ...init, headers });
  } catch (cause) {
    // Offline, DNS, connection refused — the request may or may not have been
    // received. Retrying is safe because writes carry an idempotency key.
    throw new ApiError(0, 'NETWORK_ERROR', 'We could not reach Ontopo. Check your connection.');
  }

  if (response.status === 204) return undefined as T;

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const error = payload?.error ?? {};
    throw new ApiError(
      response.status,
      error.code ?? 'UNKNOWN',
      error.message ?? 'Something went wrong.',
      error,
    );
  }
  return payload as T;
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------
export const api = {
  restaurant: (slug: string) =>
    request<{ restaurant: RestaurantSummary }>(`/api/restaurants/${slug}`).then(
      (r) => r.restaurant,
    ),

  availability: (slug: string, date: string, partySize: number, signal?: AbortSignal) =>
    request<Availability>(
      `/api/restaurants/${slug}/availability?date=${date}&partySize=${partySize}`,
      { signal },
    ),

  reserve: (
    slug: string,
    body: {
      partySize: number;
      startsAt: string;
      guestName: string;
      guestPhone?: string;
      notes?: string;
    },
    idempotencyKey: string,
  ) =>
    request<{ reservation: Reservation }>(`/api/restaurants/${slug}/reservations`, {
      method: 'POST',
      body: JSON.stringify(body),
      idempotencyKey,
    }).then((r) => r.reservation),

  myReservations: () =>
    request<{ reservations: Reservation[] }>('/api/reservations').then((r) => r.reservations),

  cancel: (publicId: string) =>
    request<{
      reservation: Reservation;
      waitlistPromotion: { guestName: string; partySize: number; time: string } | null;
    }>(`/api/reservations/${publicId}/cancel`, { method: 'POST' }),

  joinWaitlist: (
    slug: string,
    body: {
      partySize: number;
      windowStart: string;
      windowEnd: string;
      guestName: string;
      guestPhone?: string;
    },
  ) =>
    request<{ waitlistEntry: WaitlistEntry }>(`/api/restaurants/${slug}/waitlist`, {
      method: 'POST',
      body: JSON.stringify(body),
    }).then((r) => r.waitlistEntry),

  waitlistEntry: (publicId: string) =>
    request<{ waitlistEntry: WaitlistEntry }>(`/api/waitlist/${publicId}`).then(
      (r) => r.waitlistEntry,
    ),
};
