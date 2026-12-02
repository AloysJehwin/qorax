import type { SVGProps } from "react";

/** A small stroke icon set, drawn on a 24px grid at 1.6px. No icon font, no dependency. */
const PATHS = {
  guardian: ["M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z", "M9 12l2 2 4-4"],
  mandate: ["M13 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h5", "M13 3l5 5v3", "M13 3v5h5", "M17 14a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"],
  live: ["M3 12h4l2-6 4 12 2-6h6"],
  l2: ["M12 3l9 5-9 5-9-5 9-5z", "M3 12.5l9 5 9-5", "M3 17l9 5 9-5"],
  market: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M15.5 8.5l-2 5-5 2 2-5 5-2z"],
  studio: ["M12 3v4", "M12 17v4", "M3 12h4", "M17 12h4", "M6 6l2.5 2.5", "M15.5 15.5L18 18", "M6 18l2.5-2.5", "M15.5 8.5L18 6"],
  wallet: ["M4 7.5A2.5 2.5 0 0 1 6.5 5H17v4", "M4 7.5V17a2 2 0 0 0 2 2h14V9H6.5A2.5 2.5 0 0 1 4 7.5z", "M16 14h.01"],
  security: ["M7 11V8a5 5 0 0 1 10 0v3", "M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1z", "M12 15v2"],
  developers: ["M9 8l-4 4 4 4", "M15 8l4 4-4 4"],
  proof: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M8.5 12.5l2.5 2.5 4.5-5"],
  copy: ["M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1z", "M5 15V5a1 1 0 0 1 1-1h10"],
  external: ["M14 4h6v6", "M20 4l-9 9", "M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"],
  check: ["M5 12.5l4.5 4.5L19 7"],
  refresh: ["M20 11a8 8 0 1 0-2.3 5.7", "M20 4v7h-7"],
  arrow: ["M5 12h14", "M13 6l6 6-6 6"],
  plus: ["M12 5v14", "M5 12h14"],
  close: ["M6 6l12 12", "M18 6L6 18"],
  vault: ["M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z", "M7 19v2", "M17 19v2"],
  oracle: ["M12 3v3", "M12 18v3", "M4.2 7.5l2.6 1.5", "M17.2 15l2.6 1.5", "M4.2 16.5l2.6-1.5", "M17.2 9l2.6-1.5", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"],
  bolt: ["M13 3L5 13h6l-1 8 8-10h-6l1-8z"],
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, ...rest }: { name: IconName } & SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...rest}>
      {PATHS[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
