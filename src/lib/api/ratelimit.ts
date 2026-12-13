/**
 * Rate limiting for the public API.
 *
 * Uses the Workers rate-limit binding rather than counting in D1, and the trade
 * is worth stating plainly because it changes what the limit means.
 *
 * The binding counts per Cloudflare location, in memory, on a sliding window.
 * Its own documentation is explicit that it is *permissive*: a client routed to
 * two colos gets two buckets, so the effective ceiling is `limit × colos`. The
 * alternative — a row per request in D1 — would be exact and would also make
 * every API call a write, which is both slower and a much better way to exhaust
 * a database.
 *
 * For a public reading archive that is the right trade: the limit exists to stop
 * one client from pulling 3,416 articles in a tight loop, not to enforce a paid
 * quota. Someone determined to bypass it will, and that is fine — what they get
 * is public data that costs a few milliseconds of D1 time.
 *
 * Fail-open on a binding error. A limiter that breaks should not take a public
 * read-only endpoint down with it.
 */

import { tooManyRequests } from "./http.ts";

/** Requests per window, per client. */
export const LIMIT = 60;
/** Window in seconds. The binding supports 10 or 60. */
export const PERIOD = 60;

/** A parsed `RateLimit` binding, as `@cloudflare/workers-types` types it. */
export interface RateLimitLike {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * Returns a 429 response when the caller is over limit, or null to proceed.
 *
 * Keyed on the client IP: there is no identity to key on, and `CF-Connecting-IP`
 * is set by Cloudflare and cannot be forged by the client. The fallback covers
 * `astro dev`, where the header is absent and every request is the same caller.
 */
export async function enforceRateLimit(
  request: Request,
  limiter: RateLimitLike | undefined,
): Promise<Response | null> {
  if (!limiter?.limit) return null;

  const key = request.headers.get("cf-connecting-ip") ?? "local-dev";

  try {
    const { success } = await limiter.limit({ key });
    if (success) return null;
    return tooManyRequests(PERIOD);
  } catch {
    // Fail open; see the note above. The endpoint is public and read-only.
    return null;
  }
}
