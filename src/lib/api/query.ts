/**
 * The API's queries.
 *
 * Deliberately shares the `published` / visibility rules with the site rather
 * than re-deriving them: an article that is not public on the site must not be
 * public here, and the surest way to keep that true is to write the predicate
 * once.
 */

import { json } from "./http.ts";

/**
 * Thrown for anything the caller got wrong.
 *
 * The route distinguishes this from a real fault to choose between 400 and 500,
 * which is the difference between "fix your request" and "retry later".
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
  // Number("") is 0 and Number(" 3 ") is 3, so validate rather than coerce:
  // a typo should be reported, not silently turned into a different page size.
  if (!/^\d+$/.test(raw)) throw new QueryError(`\`${name}\` must be a positive integer.`);
  const value = Number(raw);
  if (value < 1) throw new QueryError(`\`${name}\` must be at least 1.`);
  return value;
}

/**
 * Decode a cursor.
 *
 * The cursor is the last row's sort key, base64'd for opacity. It is not a
 * secret and not a capability — anyone can construct one — it just keeps
 * clients from treating it as a page number they can do arithmetic on, which is
 * exactly the assumption that breaks under insertion.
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
export async function listArticles(
  db: D1Database,
  params: URLSearchParams,
  origin: string,
): Promise<Response> {
  const limit = Math.min(intParam(params, "limit", DEFAULT_LIMIT), MAX_LIMIT);
  const order = params.get("order") ?? "desc";
  if (order !== "asc" && order !== "desc") {
    throw new QueryError("`order` must be `asc` or `desc`.");
  }

  const where: string[] = [`status = 'published'`];
  const binds: unknown[] = [];

  const year = params.get("year");
  const month = params.get("month");
  if (year !== null) {
    if (!/^\d{4}$/.test(year)) throw new QueryError("`year` must be a four-digit year, e.g. 3309.");
    // Range predicate rather than substr(): it uses the (status, published)
    // index, where substr(published, 1, 4) would force a scan of every row.
    const from = month !== null ? `${year}-${month.padStart(2, "0")}-01` : `${year}-01-01`;
    const to = month !== null ? `${year}-${month.padStart(2, "0")}-32` : `${year}-13-01`;
    where.push(`published >= ? AND published < ?`);
    binds.push(from, to);
  } else if (month !== null) {
    throw new QueryError("`month` requires `year`.");
  }

  const cursor = params.get("cursor");
  if (cursor) {
    const at = decodeCursor(cursor);
    // Keyset, matching the ORDER BY exactly: a bare `published < ?` would drop
    // rows that share a date with the cursor.
    const op = order === "desc" ? "<" : ">";
    where.push(`(published ${op} ? OR (published = ? AND id ${op} ?))`);
    binds.push(at.published, at.published, at.id);
  }

  const q = params.get("q")?.trim();
  if (q) {
    // Search reuses the site's bigram route, so an API caller gets the same
    // matches a reader does. The ids come from the FTS table, then the rows are
    // re-read from `articles` for the bodies.
    const ids = await searchIds(db, q, limit * 4);
    if (ids.length === 0) return json({ data: [], pagination: { next: null } });
    where.push(`id IN (${ids.map(() => "?").join(", ")})`);
    binds.push(...ids);
  }

  const sql = `SELECT ${COLUMNS} FROM articles WHERE ${where.join(" AND ")}
    ORDER BY published ${order}, id ${order} LIMIT ?`;
  // One extra row, to know whether there is a next page without a second query.
  const { results } = await db
    .prepare(sql)
    .bind(...binds, limit + 1)
    .all<Row>();

  const rows = results ?? [];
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

/** Bigram search ids, newest first, capped. */
async function searchIds(db: D1Database, query: string, cap: number): Promise<string[]> {
  const { encodeEnglishQuery, encodeQuery, isLatinQuery, needsLikeFallback } =
    await import("../segment.ts");

  // Same split as the site: no Han character means English, and English has its
  // own index. Without this the API could only answer a Latin query with LIKE.
  if (isLatinQuery(query)) {
    const expr = encodeEnglishQuery(query);
    if (!expr) return [];
    const { results } = await db
      .prepare(
        `SELECT f.id FROM en_fts f JOIN articles a ON a.id = f.id
         WHERE en_fts MATCH ? AND a.status = 'published'
         ORDER BY a.published DESC LIMIT ?`,
      )
      .bind(expr, cap)
      .all<{ id: string }>();
    return (results ?? []).map((r) => r.id);
  }

  if (needsLikeFallback(query)) {
    const pattern = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const { results } = await db
      .prepare(
        `SELECT id FROM articles WHERE status = 'published'
           AND (content_zh LIKE ? ESCAPE '\\' OR title_zh LIKE ?
                OR content_en LIKE ? ESCAPE '\\' OR title_en LIKE ? ESCAPE '\\')
         ORDER BY published DESC LIMIT ?`,
      )
      .bind(pattern, pattern, pattern, pattern, cap)
      .all<{ id: string }>();
    return (results ?? []).map((r) => r.id);
  }

  const expr = encodeQuery(query);
  if (!expr) return [];
  const { results } = await db
    .prepare(
      `SELECT f.id FROM articles_fts f JOIN articles a ON a.id = f.id
       WHERE articles_fts MATCH ? AND a.status = 'published'
       ORDER BY a.published DESC LIMIT ?`,
    )
    .bind(expr, cap)
    .all<{ id: string }>();
  return (results ?? []).map((r) => r.id);
}

/** GET /api/articles/:id */
export async function getArticle(
  db: D1Database,
  id: string,
  origin: string,
): Promise<Response | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM articles WHERE id = ? AND status = 'published'`)
    .bind(id)
    .first<Row>();
  if (!row) return null;
  return json({ data: toResource(row, origin) });
}
