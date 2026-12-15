/**
 * Article reads.
 *
 * Kept separate from search.ts so the query shapes are visible in one place:
 * these are the only statements the public site runs, and each maps to a page.
 */
import { sql, sqlOne } from "./pg.ts";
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
  return sql<ArticleSummary>(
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
  return sql<ArticleSummary>(
    `SELECT ${SUMMARY_COLUMNS} FROM articles
     WHERE ${PUBLIC} AND published >= $1 AND published < $2
     ORDER BY published ASC, id
     LIMIT $3`,
    [from, to, limit],
  );
}

export async function getArticle(id: string): Promise<Article | null> {
  return sqlOne<Article>(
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

/** Every year/month with at least one published article, for the archive nav. */
export async function listMonths(): Promise<MonthCount[]> {
  return sql<MonthCount>(
    `SELECT substr(published, 1, 4) AS "year",
            substr(published, 6, 2) AS "month",
            COUNT(*)::int AS "count"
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
 */
export async function getNeighbours(a: ArticleSummary): Promise<Neighbours> {
  const [prev, next] = await Promise.all([
    sqlOne<ArticleSummary>(
      `SELECT ${SUMMARY_COLUMNS} FROM articles
       WHERE ${PUBLIC} AND (published < $1 OR (published = $1 AND id < $2))
       ORDER BY published DESC, id DESC LIMIT 1`,
      [a.published, a.id],
    ),
    sqlOne<ArticleSummary>(
      `SELECT ${SUMMARY_COLUMNS} FROM articles
       WHERE ${PUBLIC} AND (published > $1 OR (published = $1 AND id > $2))
       ORDER BY published ASC, id ASC LIMIT 1`,
      [a.published, a.id],
    ),
  ]);
  return { prev, next };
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
  const row = await sqlOne<{ at: string | null }>(
    `SELECT max(updated_at) AS "at" FROM articles WHERE ${PUBLIC}`,
  );
  return row?.at ?? null;
}

export async function countPublished(): Promise<number> {
  const row = await sqlOne<{ n: number }>(
    `SELECT count(*)::int AS "n" FROM articles WHERE ${PUBLIC}`,
  );
  return row?.n ?? 0;
}
