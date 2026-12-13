/**
 * A machine-readable GalNet archive.
 *
 * The shape is the deliverable, so the decisions are worth stating:
 *
 *   - **Both languages, always, side by side.** `title: { en, zh }` and
 *     `body: { en, zh }` rather than a `?lang=` switch. A caller who has the
 *     record has both, which is what an aligned corpus needs; a switch would
 *     double the request count and make alignment a join on the client.
 *
 *   - **Envelope, never a bare array.** `{ data, pagination }` on success and
 *     `{ error }` on failure. A bare array has nowhere to put the next cursor,
 *     and an error that shares a shape with success is how clients end up
 *     rendering `undefined`.
 *
 *   - **Cursor pagination, not offsets.** Ordered by `published, id` descending.
 *     An offset shifts every time the pipeline publishes, silently skipping or
 *     repeating rows mid-walk — a failure mode that only shows up on the client.
 *
 *   - **D1 is the source.** Same rows the site reads, so an article is in the
 *     API the moment it is published, with no separate export step.
 *
 *   - **Rate limited per client.** See ../../lib/api/ratelimit.ts.
 */
import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { listArticles, QueryError } from "../../../lib/api/query.ts";
import { enforceRateLimit } from "../../../lib/api/ratelimit.ts";
import { errorResponse } from "../../../lib/api/http.ts";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  // Checked before any query is prepared: an unauthenticated endpoint's only
  // protection on the database is this, so it cannot come after the work.
  const limited = await enforceRateLimit(request, env.API_RATE_LIMITER);
  if (limited) return limited;

  const params = new URL(request.url).searchParams;

  try {
    return await listArticles(env.DB, params, new URL(request.url).origin);
  } catch (err) {
    // A bad query parameter is the caller's problem, but it must not look like
    // a server fault — the distinction is what tells a client whether to retry.
    if (err instanceof QueryError) {
      return errorResponse(400, "invalid_parameter", err.message);
    }
    return errorResponse(500, "internal_error", "The query failed.");
  }
};
