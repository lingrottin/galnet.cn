/**
 * Response shapes for the public API.
 *
 * JSON is compact (`JSON.stringify` with no indent): a 100-article page is
 * about 40 KB either way, and the unindented form is the one a client parses.
 */

export interface ApiError {
  error: {
    /** Stable, machine-readable. Clients branch on this, never on the message. */
    code: string;
    message: string;
    /** Seconds until the same request may be retried, when that is knowable. */
    retry_after?: number;
  };
}

const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  // No CORS preflight is needed for a plain GET, but any site may read this.
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

export function json(body: unknown, init: { status?: number; maxAge?: number } = {}): Response {
  const headers = new Headers(HEADERS);
  // Public data with a request-time database behind it: a short shared cache
  // absorbs a burst of identical crawls without going stale in any way a
  // reader would notice.
  headers.set("Cache-Control", `public, max-age=${init.maxAge ?? 60}`);
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  retryAfter?: number,
): Response {
  const body: ApiError = { error: { code, message } };
  if (retryAfter !== undefined) body.error.retry_after = retryAfter;

  const res = json(body, { status, maxAge: 0 });
  res.headers.set("Cache-Control", "no-store");
  if (retryAfter !== undefined) res.headers.set("Retry-After", String(retryAfter));
  return res;
}

/** 429, with the retry window the limiter reported. */
export function tooManyRequests(retryAfter: number, message?: string): Response {
  return errorResponse(
    429,
    "rate_limited",
    message ??
      `Too many requests. This endpoint allows 60 requests per ${retryAfter} seconds per client.`,
    retryAfter,
  );
}
