/** Small inline icon set — no icon library, no network request, no bundle tax. */
const base = {
  width: 18,
  height: 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

export const CheckIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...base} width={size} height={size} aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

export const ClockIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...base} width={size} height={size} aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </svg>
);

export const CalendarIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...base} width={size} height={size} aria-hidden="true">
    <rect x="3" y="5" width="18" height="16" rx="2" />
    <path d="M8 3v4M16 3v4M3 10h18" />
  </svg>
);

export const UsersIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...base} width={size} height={size} aria-hidden="true">
    <path d="M16 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="3.2" />
    <path d="M22 20v-2a4 4 0 0 0-3-3.87M16 4.13A4 4 0 0 1 16 11.9" />
  </svg>
);

export const AlertIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...base} width={size} height={size} aria-hidden="true">
    <path d="M12 9v4M12 17h.01" />
    <path d="M10.3 3.9 2.4 17.5A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
  </svg>
);

export const XIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...base} width={size} height={size} aria-hidden="true">
    <path d="M18 6 6 18M6 6l12 12" />
  </svg>
);

export const BellIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...base} width={size} height={size} aria-hidden="true">
    <path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
    <path d="M13.7 21a2 2 0 0 1-3.4 0" />
  </svg>
);

export const MoonIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...base} width={size} height={size} aria-hidden="true">
    <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
  </svg>
);

export const TableIcon = ({ size = 18 }: { size?: number }) => (
  <svg {...base} width={size} height={size} aria-hidden="true">
    <path d="M3 9h18M5 9v11M19 9v11M4 5h16l1 4H3l1-4Z" />
  </svg>
);
