/**
 * Article reads.
 *
 * Kept separate from search.ts so the query shapes are visible in one place:
 * these are the only statements the public site runs, and each maps to a page.
 */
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
 * GalNet bodies open with a one-sentence standfirst — the same thing Frontier
 * enlarges on its own site — so the first paragraph is the natural summary and
 * needs no separate column. Truncation happens in SQL with substr() rather than
 * shipping whole bodies to the list page and cutting them in the template: a
 * list of 20 articles would otherwise transfer ~40 KB of text the reader never
 * sees.
 *
 * 120 characters is about four lines at the list's column width. The ellipsis
 * is added only when truncation actually happened, which SQL can tell by
 * comparing lengths.
 */
const LEAD_CHARS = 120;

const SUMMARY_COLUMNS = `id, published, title_zh AS titleZh, title_en AS titleEn, image_key AS imageKey,
  CASE WHEN length(content_zh) > ${LEAD_CHARS}
       THEN substr(content_zh, 1, ${LEAD_CHARS}) || '…'
       ELSE content_zh END AS lead`;

/** Only ever selects rows a reader is allowed to see. */
const PUBLIC = `status = 'published'`;

export async function listRecent(db: D1Database, limit = 20): Promise<ArticleSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} FROM articles
       WHERE ${PUBLIC}
       ORDER BY published DESC, id
       LIMIT ?`,
    )
    .bind(limit)
    .all<ArticleSummary>();
  return results ?? [];
}

export async function listByMonth(
  db: D1Database,
  year: string,
  month: string,
  limit = 500,
): Promise<ArticleSummary[]> {
  // `published` is 'YYYY-MM-DD', so a prefix range uses the index and avoids
  // substr() — which would force a scan and, worse, would not be sargable on
  // the (status, published) index.
  //
  // The month is zero-padded here rather than at the call sites because the URL
  // carries whatever the reader typed: /archive/3305/5 is a reasonable thing to
  // ask for, and `'3305-5-01'` sorts after every `'3305-05-*'` row, so the range
  // matched nothing and the page said the month was empty.
  const mm = month.padStart(2, "0");
  const from = `${year}-${mm}-01`;
  const to = `${year}-${mm}-32`;
  const { results } = await db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} FROM articles
       WHERE ${PUBLIC} AND published >= ? AND published < ?
       ORDER BY published ASC, id
       LIMIT ?`,
    )
    .bind(from, to, limit)
    .all<ArticleSummary>();
  return results ?? [];
}

export async function getArticle(db: D1Database, id: string): Promise<Article | null> {
  return db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS}, url, content_zh AS contentZh, content_en AS contentEn,
              content_en_chars AS contentEnChars, model, translated_at AS translatedAt
       FROM articles
       WHERE id = ? AND ${PUBLIC}`,
    )
    .bind(id)
    .first<Article>();
}

export interface MonthCount {
  year: string;
  month: string;
  count: number;
}

/** Every year/month with at least one published article, for the archive nav. */
export async function listMonths(db: D1Database): Promise<MonthCount[]> {
  const { results } = await db
    .prepare(
      `SELECT substr(published, 1, 4) AS year,
              substr(published, 6, 2) AS month,
              COUNT(*) AS count
       FROM articles
       WHERE ${PUBLIC}
       GROUP BY year, month
       ORDER BY year DESC, month DESC`,
    )
    .all<MonthCount>();
  return results ?? [];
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
export async function getNeighbours(db: D1Database, a: ArticleSummary): Promise<Neighbours> {
  const [prev, next] = await Promise.all([
    db
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM articles
         WHERE ${PUBLIC} AND (published < ? OR (published = ? AND id < ?))
         ORDER BY published DESC, id DESC LIMIT 1`,
      )
      .bind(a.published, a.published, a.id)
      .first<ArticleSummary>(),
    db
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM articles
         WHERE ${PUBLIC} AND (published > ? OR (published = ? AND id > ?))
         ORDER BY published ASC, id ASC LIMIT 1`,
      )
      .bind(a.published, a.published, a.id)
      .first<ArticleSummary>(),
  ]);
  return { prev: prev ?? null, next: next ?? null };
}

/** Re-export so pages import one module. */
export type { SearchHit };

/**
 * When the archive last changed, as the newest article's `updated_at`.
 *
 * Used for the "更新日期" line on the home page. Deliberately the newest row
 * rather than the request time: the reader wants to know how fresh the archive
 * is, and a clock would tell them when they arrived instead.
 *
 * Returns null on an empty table so the caller can omit the line rather than
 * print an epoch date.
 */
export async function lastUpdated(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare(`SELECT max(updated_at) AS at FROM articles WHERE ${PUBLIC}`)
    .first<{ at: string | null }>();
  return row?.at ?? null;
}
