/**
 * Article reads.
 *
 * Kept separate from search.ts so the query shapes are visible in one place:
 * these are the only statements the public site runs, and each maps to a page.
 *
 * Every read here goes through the cache in `store.ts`. That is not a
 * performance nicety: the PostgreSQL instance bills by active window, so a
 * read that is served from the cache is a window that never becomes billable.
 * The archive's shape — the month index, the recent list, the counters — is
 * stable between publications, so a short-lived cache loses nothing.
 */
import { cachedSql, cachedSqlOne, sql } from "./store.ts";
import type { SearchHit } from "./search.ts";

export interface ArticleSummary {
  id: string;
  published: string;
  titleZh: string;
  titleEn: string;
  imageKey: string | null;
  /** First part of the Chinese body, for the list preview. */
  lead: string;
}

export interface Article extends ArticleSummary {
  contentZh: string;
  /** The Frontier original, for the reader's "view original" toggle. */
  contentEn: string | null;
  contentEnChars: number;
  model: string | null;
  translatedAt: string | null;
  /** The canonical Frontier URL, for the "read on the official site" link. */
  url: string;
}

/**
 * The lead paragraph, as a preview.
 *
 * GalNet bodies open with a one-sentence standfirst, so the first paragraph is
 * the natural summary and needs no separate column. Truncation happens in SQL
 * with substr() rather than shipping whole bodies to the list page.
 * PostgreSQL's substr() and length() count characters, matching SQLite.
 */
const LEAD_CHARS = 120;

const SUMMARY_COLUMNS = `id, published, title_zh AS "titleZh", title_en AS "titleEn", image_key AS "imageKey",
  CASE WHEN length(content_zh) > ${LEAD_CHARS}
       THEN substr(content_zh, 1, ${LEAD_CHARS}) || '…'
       ELSE content_zh END AS "lead"`;

/** Only ever selects rows a reader is allowed to see. */
const PUBLIC = `status = 'published'`;

export async function listRecent(limit = 20): Promise<ArticleSummary[]> {
  return cachedSql<ArticleSummary>(
    `recent:${limit}`,
    `SELECT ${SUMMARY_COLUMNS} FROM articles
     WHERE ${PUBLIC}
     ORDER BY published DESC, id
     LIMIT $1`,
    [limit],
  );
}

export async function listByMonth(
  year: string,
  month: string,
  limit = 500,
): Promise<ArticleSummary[]> {
  // `published` is 'YYYY-MM-DD'; the prefix range uses the (status, published)
  // index. The month is zero-padded here rather than at the call site:
  // /archive/3305/5 is a reasonable thing to ask for.
  const mm = month.padStart(2, "0");
  const from = `${year}-${mm}-01`;
  const to = `${year}-${mm}-32`;
  return cachedSql<ArticleSummary>(
    `month:${year}:${mm}:${limit}`,
    `SELECT ${SUMMARY_COLUMNS} FROM articles
     WHERE ${PUBLIC} AND published >= $1 AND published < $2
     ORDER BY published ASC, id
     LIMIT $3`,
    [from, to, limit],
  );
}

export async function getArticle(id: string): Promise<Article | null> {
  return cachedSqlOne<Article>(
    `article:${id}`,
    `SELECT ${SUMMARY_COLUMNS}, url, content_zh AS "contentZh", content_en AS "contentEn",
            content_en_chars AS "contentEnChars", model, translated_at AS "translatedAt"
     FROM articles
     WHERE id = $1 AND ${PUBLIC}`,
    [id],
  );
}

export interface MonthCount {
  year: string;
  month: string;
  count: number;
}

/**
 * The glossary entries that get annotated onto an article body.
 *
 * The same for every article, so it is cached: it changes only when a term is
 * added or re-rendered, which is rare, and every article page used to re-read
 * all of it from the database.
 */
export interface GlossaryEntry {
  zh: string;
  en: string;
  category: string;
  /** A short introduction, or null when the term has not been described yet. */
  description: string | null;
  /** The concept's Fandom page, or null when it has none. */
  fandomUrl: string | null;
}

export async function loadGlossary(): Promise<GlossaryEntry[]> {
  return cachedSql<GlossaryEntry>(
    "glossary-annotate",
    `SELECT r.zh_form AS zh,
            r.en_display AS en,
            c.category,
            c.description_zh AS description,
            c.fandom_url AS "fandomUrl"
     FROM glossary_reader_entries r
     JOIN glossary_concepts c ON c.id = r.concept_id
     WHERE r.mark_in_article = 1
     ORDER BY r.sort_order, r.zh_form`,
  );
}

/** Every year/month with at least one published article, for the archive nav. */
export async function listMonths(): Promise<MonthCount[]> {
  return cachedSql<MonthCount>(
    "months",
    `SELECT substr(published, 1, 4) AS "year",
            substr(published, 6, 2) AS "month",
            COUNT(*) AS "count"
     FROM articles
     WHERE ${PUBLIC}
     GROUP BY substr(published, 1, 4), substr(published, 6, 2)
     ORDER BY "year" DESC, "month" DESC`,
  );
}

export interface Neighbours {
  prev: ArticleSummary | null;
  next: ArticleSummary | null;
}

/**
 * The chronologically adjacent articles.
 *
 * Walked by date rather than by array position so the prev/next links stay
 * correct when a backfill inserts an older article later.
 *
 * Both neighbours are fetched in one statement. They used to be two parallel
 * reads; the article page loads its neighbours and its glossary together, so
 * the two neighbours became the second and third concurrent statements of one
 * page view. They are cheap to combine — each is a one-row lookup against the
 * same index — and one statement is one less round trip.
 */
export async function getNeighbours(a: ArticleSummary): Promise<Neighbours> {
  const rows = await sql<ArticleSummary>(
    `SELECT * FROM (
       SELECT * FROM (SELECT ${SUMMARY_COLUMNS} FROM articles
         WHERE ${PUBLIC} AND (published < $1 OR (published = $1 AND id < $2))
         ORDER BY published DESC, id DESC LIMIT 1)
       UNION ALL
       SELECT * FROM (SELECT ${SUMMARY_COLUMNS} FROM articles
         WHERE ${PUBLIC} AND (published > $1 OR (published = $1 AND id > $2))
         ORDER BY published ASC, id ASC LIMIT 1)
     ) AS neighbours
     ORDER BY published`,
    [a.published, a.id],
  );

  // The earlier row is `prev` and the later one is `next`; the ordering above
  // puts them in that order regardless of which one exists.
  const prev = rows.find(
    (r) => r.published < a.published || (r.published === a.published && r.id < a.id),
  );
  const next = rows.find((r) => r !== prev);
  return { prev: prev ?? null, next: next ?? null };
}

/** Re-export so pages import one module. */
export type { SearchHit };

/**
 * When the archive last changed, as the newest article's `updated_at`.
 *
 * Deliberately the newest row rather than the request time: the reader wants
 * to know how fresh the archive is, and a clock would tell them when they
 * arrived instead. Null on an empty table so the caller omits the line.
 */
export async function lastUpdated(): Promise<string | null> {
  const row = await cachedSqlOne<{ at: string | null }>(
    "last-updated",
    `SELECT max(updated_at) AS "at" FROM articles WHERE ${PUBLIC}`,
  );
  return row?.at ?? null;
}

export async function countPublished(): Promise<number> {
  const row = await cachedSqlOne<{ n: number }>(
    "count-published",
    `SELECT count(*) AS "n" FROM articles WHERE ${PUBLIC}`,
  );
  // PostgreSQL returns a bigint as a string and SQLite returns a number, so
  // the value is normalised here rather than at each call site.
  return Number(row?.n ?? 0);
}

/**
 * The home page's three reads, in one statement.
 *
 * The home page shows the ten most recent articles, the archive's total and
 * when it last changed. Those are three separate reads today. They are also
 * three separate reads of the same table, and the page shows them together, so
 * they belong in one statement.
 *
 * This does not change the bill — the three would have shared one window
 * anyway — but it does mean the page renders from one round trip instead of
 * three, and one consistent snapshot instead of three that could disagree if a
 * publish landed between them.
 */
export interface HomeData {
  recent: ArticleSummary[];
  updatedAt: string | null;
  total: number;
}

export async function homeData(limit = 10): Promise<HomeData> {
  const rows = await cachedSql<{ recent: string; updatedAt: string | null; total: number }>(
    `home:${limit}`,
    `WITH recent AS (
       SELECT ${SUMMARY_COLUMNS} FROM articles
       WHERE ${PUBLIC}
       ORDER BY published DESC, id
       LIMIT $1
     ), stats AS (
       SELECT max(updated_at) AS "updatedAt", count(*) AS "total"
       FROM articles WHERE ${PUBLIC}
     )
     SELECT (SELECT json_agg(json_build_object(
               'id', id, 'published', published, 'titleZh', "titleZh", 'titleEn', "titleEn",
               'imageKey', "imageKey", 'lead', "lead"))
             FROM recent) AS recent,
            (SELECT "updatedAt" FROM stats) AS "updatedAt",
            (SELECT "total" FROM stats) AS "total"`,
    [limit],
  );

  const row = rows[0];
  const recent = parseJsonArray<ArticleSummary>(row?.recent);
  return {
    recent,
    updatedAt: row?.updatedAt ?? null,
    total: Number(row?.total ?? 0),
  };
}

/**
 * Read a JSON array out of a text column.
 *
 * PostgreSQL's `json_agg` and SQLite's `json_group_array` differ in one
 * place: SQLite returns the array as a string, PostgreSQL returns it already
 * parsed. Both are handled here so the caller gets the same shape from either
 * backend.
 */
function parseJsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}
