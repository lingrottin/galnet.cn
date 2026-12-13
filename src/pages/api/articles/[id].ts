/**
 * GET /api/articles/:id — one article, both languages.
 *
 * 404 rather than an empty record for an unknown id, so a client can tell
 * "no such article" from "an article with no body".
 */
import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { getArticle } from "../../../lib/api/query.ts";
import { enforceRateLimit } from "../../../lib/api/ratelimit.ts";
import { errorResponse } from "../../../lib/api/http.ts";

export const prerender = false;

export const GET: APIRoute = async ({ request, params }) => {
  const limited = await enforceRateLimit(request, env.API_RATE_LIMITER);
  if (limited) return limited;

  const id = params.id;
  if (!id) return errorResponse(400, "invalid_parameter", "An article id is required.");

  const res = await getArticle(env.DB, id, new URL(request.url).origin);
  if (!res) {
    return errorResponse(404, "not_found", `No published article with id \`${id}\`.`);
  }
  return res;
};
