/**
 * In-universe date for a real timestamp.
 *
 * Elite Dangerous runs a 1:1 calendar offset from ours: 2026 in the outside
 * world is 3312 in GalNet, month and day unchanged. The offset is a constant,
 * not a rate, so no epoch arithmetic is involved — which is also why this stays
 * correct without a table of leap-second adjustments.
 */

/** 3312 - 2026. Added to the real year to get the in-game one. */
export const GALNET_YEAR_OFFSET = 1286;

export interface GalnetDate {
  year: number;
  month: number;
  day: number;
  /** UTC clock, zero-padded, for the ticker. */
  hh: string;
  mm: string;
  ss: string;
}

/**
 * Convert a Date to the in-universe date, read in UTC.
 *
 * Deliberately UTC rather than the visitor's zone: GalNet is a single galactic
 * news service, and the footer clock is meant to read like a station clock, not
 * like the reader's wristwatch. It also keeps the server-rendered value and the
 * browser-updated value identical for a visitor in any timezone.
 */
export function toGalnet(now: Date): GalnetDate {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return {
    year: now.getUTCFullYear() + GALNET_YEAR_OFFSET,
    month: now.getUTCMonth() + 1,
    day: now.getUTCDate(),
    hh: pad(now.getUTCHours()),
    mm: pad(now.getUTCMinutes()),
    ss: pad(now.getUTCSeconds()),
  };
}

/** "3312 年 12 月 13 日 15:51:00" — the footer's format. */
export function formatGalnet(d: GalnetDate): string {
  return `${d.year} 年 ${d.month} 月 ${d.day} 日 ${d.hh}:${d.mm}:${d.ss}`;
}

/** "3312-12-13 15:20:00" — the compact form used for "updated at". */
export function formatGalnetCompact(d: GalnetDate): string {
  return `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")} ${d.hh}:${d.mm}:${d.ss}`;
}
