/**
 * The API's queries.
 *
 * Shares the `published` visibility rule with the site: an article not public
 * on the site must not be public here.
 */
import { json } from "./http.ts";
import { sql, sqlOne } from "../store.ts";
import type { Param } from "../store.ts";
import { englishTsQuery, isLatinQuery, likePattern, searchTerms } from "../segment.ts";

/**
 * Thrown for anything the caller got wrong.
 *
 * The route distinguishes this from a real fault to choose between 400 and 500.
 */
export class QueryError extends Error {}

/** Page size bounds. The default matches the site's own list length. */
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

export interface ArticleResource {
  id: string;
  url: string;
  published: string;
  title: { en: string; zh: string };
  body: { en: string; zh: string };
  image: { key: string; url: string } | null;
  model: string | null;
  translated_at: string | null;
  updated_at: string;
}

interface Row {
  id: string;
  url: string;
  published: string;
  title_en: string;
  title_zh: string;
  content_en: string;
  content_zh: string;
  image_key: string | null;
  model: string | null;
  translated_at: string | null;
  updated_at: string;
}

const COLUMNS = `id, url, published, title_en, title_zh, content_en, content_zh,
  image_key, model, translated_at, updated_at`;

/** What a caller gets back, in both languages. */
function toResource(row: Row, origin: string): ArticleResource {
  return {
    id: row.id,
    url: row.url,
    published: row.published,
    title: { en: row.title_en, zh: row.title_zh },
    body: { en: row.content_en, zh: row.content_zh },
    image: row.image_key
      ? { key: row.image_key, url: new URL(`/img/${row.image_key}`, origin).toString() }
      : null,
    model: row.model,
    translated_at: row.translated_at,
    updated_at: row.updated_at,
  };
}

function intParam(params: URLSearchParams, name: string, fallback: number): number {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) throw new QueryError(`\`${name}\` must be a positive integer.`);
  const value = Number(raw);
  if (value < 1) throw new QueryError(`\`${name}\` must be at least 1.`);
  return value;
}

/**
 * Decode a cursor.
 *
 * The cursor is the last row's sort key, base64'd for opacity. It is not a
 * secret and not a capability — anyone can construct one.
 */
function decodeCursor(raw: string): { published: string; id: string } {
  try {
    const decoded = JSON.parse(atob(raw)) as { published?: string; id?: string };
    if (!decoded.published || !decoded.id) throw new Error("missing fields");
    return { published: decoded.published, id: decoded.id };
  } catch {
    throw new QueryError(
      "`cursor` is not a valid cursor. Use `pagination.next` from a previous response.",
    );
  }
}

function encodeCursor(row: { published: string; id: string }): string {
  return btoa(JSON.stringify({ published: row.published, id: row.id }));
}

/**
 * GET /api/articles
 *
 * Parameters:
 *   q       — full-text search over the Chinese and English bodies
 *   year    — 3301..3312, in-universe
 *   month   — 1..12, requires `year`
 *   limit   — 1..100, default 20
 *   cursor  — opaque; the `next` value from a previous page
 *   order   — `desc` (default, newest first) or `asc`
 */
export async function listArticles(params: URLSearchParams, origin: string): Promise<Response> {
  const limit = Math.min(intParam(params, "limit", DEFAULT_LIMIT), MAX_LIMIT);
  const order = params.get("order") ?? "desc";
  if (order !== "asc" && order !== "desc") {
    throw new QueryError("`order` must be `asc` or `desc`.");
  }

  const where: string[] = [`status = 'published'`];
  const binds: Param[] = [];

  const year = params.get("year");
  const month = params.get("month");
  if (year !== null) {
    if (!/^\d{4}$/.test(year)) throw new QueryError("`year` must be a four-digit year, e.g. 3309.");
    const from = month !== null ? `${year}-${month.padStart(2, "0")}-01` : `${year}-01-01`;
    const to = month !== null ? `${year}-${month.padStart(2, "0")}-32` : `${year}-13-01`;
    where.push(`published >= $${binds.length + 1} AND published < $${binds.length + 2}`);
    binds.push(from, to);
  } else if (month !== null) {
    throw new QueryError("`month` requires `year`.");
  }

  const cursor = params.get("cursor");
  if (cursor) {
    const at = decodeCursor(cursor);
    const op = order === "desc" ? "<" : ">";
    where.push(
      `(published ${op} $${binds.length + 1} OR (published = $${binds.length + 2} AND id ${op} $${binds.length + 3}))`,
    );
    binds.push(at.published, at.published, at.id);
  }

  const q = params.get("q")?.trim();
  if (q) {
    // Search reuses the site's query rules, so an API caller gets the same
    // matches a reader does. The ids come first, then rows are re-read.
    const ids = await searchIds(q, limit * 4);
    if (ids.length === 0) return json({ data: [], pagination: { next: null } });
    // `ANY` takes an array parameter: PostgreSQL matches the id against the
    // list, and the SQLite backend rewrites it to `json_each`.
    where.push(`id = ANY($${binds.length + 1})`);
    binds.push(ids);
  }

  const sqlText = `SELECT ${COLUMNS} FROM articles WHERE ${where.join(" AND ")}
    ORDER BY published ${order}, id ${order} LIMIT $${binds.length + 1}`;
  const rows = await sql<Row>(sqlText, [...binds, limit + 1]);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  return json({
    data: page.map((r) => toResource(r, origin)),
    pagination: {
      next: hasMore ? encodeCursor(page[page.length - 1]!) : null,
      limit,
      order,
    },
  });
}

/** Search ids, newest first, capped. */
async function searchIds(query: string, cap: number): Promise<string[]> {
  if (isLatinQuery(query)) {
    const expr = englishTsQuery(query);
    if (!expr) return [];
    const rows = await sql<{ id: string }>(
      `SELECT id FROM articles WHERE status = 'published'
         AND search_en @@ to_tsquery('english', $1)
       ORDER BY published DESC LIMIT $2`,
      [expr, cap],
    );
    return rows.map((r) => r.id);
  }

  const terms = searchTerms(query);
  if (!terms.length) return [];
  const perTerm = terms
    .map((_, i) => `(title_zh ILIKE $${i + 1} OR content_zh ILIKE $${i + 1})`)
    .join(" AND ");
  const rows = await sql<{ id: string }>(
    `SELECT id FROM articles WHERE status = 'published' AND ${perTerm}
     ORDER BY published DESC LIMIT $${terms.length + 1}`,
    [...terms.map(likePattern), cap],
  );
  return rows.map((r) => r.id);
}

/** GET /api/articles/:id */
export async function getArticle(id: string, origin: string): Promise<Response | null> {
  const row = await sqlOne<Row>(
    `SELECT ${COLUMNS} FROM articles WHERE id = $1 AND status = 'published'`,
    [id],
  );
  if (!row) return null;
  return json({ data: toResource(row, origin) });
}
