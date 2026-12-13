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
}

export interface Article extends ArticleSummary {
  contentZh: string;
  contentEnChars: number;
  model: string | null;
  translatedAt: string | null;
}

const SUMMARY_COLUMNS = `id, published, title_zh AS titleZh, title_en AS titleEn, image_key AS imageKey`;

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
  const from = `${year}-${month}-01`;
  const to = `${year}-${month}-32`;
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
      `SELECT ${SUMMARY_COLUMNS}, content_zh AS contentZh, content_en_chars AS contentEnChars,
              model, translated_at AS translatedAt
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
