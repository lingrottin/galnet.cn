/**
 * The work queue, in PostgreSQL.
 *
 * There is no separate queue service. Frontier publishes an article every three
 * or four days, so the entire queue is "rows whose status is pending" — one
 * indexed SELECT and one conditional UPDATE.
 *
 * Status transitions:
 *
 *   pending ──claim──> translating ──ok──> published
 *      ↑                    │
 *      └─────retry──────────┤
 *                           └──exhausted──> rejected
 *
 * A row left in `translating` is an invocation that died mid-article.
 * `reclaimStale` returns those to `pending` after an hour.
 */
import { sql } from "../../src/lib/store.ts";

export type ArticleStatus = "pending" | "translating" | "draft" | "published" | "rejected";

export interface QueuedArticle {
  id: string;
  url: string;
  published: string;
  titleEn: string;
  attempts: number;
}

/** The public slug: the last segment of the Frontier URL, lowercased. */
export function slugOf(url: string): string {
  const seg = url.split("/").filter(Boolean).pop() ?? url;
  return seg.toLowerCase();
}

/**
 * Insert discovered articles, doing nothing if already known.
 *
 * One multi-row INSERT with ON CONFLICT DO NOTHING; the returned rows are the
 * ones actually inserted. `content_en_chars` is NOT NULL and 0 is the honest
 * value: no body has been seen yet.
 */
export async function enqueue(
  items: { url: string; title: string; published: string }[],
): Promise<number> {
  if (items.length === 0) return 0;
  const now = new Date().toISOString();

  const params: (string | number)[] = [];
  const rows = items.map((item) => {
    const base = params.length;
    params.push(slugOf(item.url), item.url, item.published, item.title, now, now);
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, 0, 'pending', $${base + 5}, $${base + 6})`;
  });
  const inserted = await sql<{ id: string }>(
    `INSERT INTO articles (id, url, published, title_en, content_en_chars, status, created_at, updated_at)
     VALUES ${rows.join(", ")}
     ON CONFLICT DO NOTHING
     RETURNING id`,
    params,
  );
  return inserted.length;
}

/** The highest `published` date the archive knows, or null when empty. */
export async function newestPublished(): Promise<string | null> {
  const rows = await sql<{ p: string | null }>(`SELECT max(published) AS p FROM articles`);
  return rows[0]?.p ?? null;
}

/**
 * Claim the next article to work on.
 *
 * Claiming is a single conditional UPDATE: two overlapping invocations would
 * otherwise both read the same pending row. The CTE picks one row and the UPDATE
 * returns nothing if another invocation won the race.
 */
export async function claimNext(): Promise<QueuedArticle | null> {
  const now = new Date().toISOString();
  const rows = await sql<QueuedArticle>(
    `UPDATE articles SET status = 'translating', attempts = attempts + 1, updated_at = $1
     WHERE id = (
       SELECT id FROM articles WHERE status = 'pending' ORDER BY published DESC LIMIT 1
     ) AND status = 'pending'
     RETURNING id, url, published, title_en AS "titleEn", attempts`,
    [now],
  );
  return rows[0] ?? null;
}

const STALE_MS = 60 * 60 * 1000;

/**
 * Return abandoned claims to the queue.
 *
 * A process killed mid-article leaves its row in `translating` with no one to
 * finish it. Nothing else would ever move it, so the archive would silently
 * fall behind.
 */
export async function reclaimStale(): Promise<number> {
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();
  const rows = await sql<{ id: string }>(
    `UPDATE articles SET status = 'pending', last_error = 'reclaimed after a stale claim', updated_at = $1
     WHERE status = 'translating' AND updated_at < $2 RETURNING id`,
    [new Date().toISOString(), cutoff],
  );
  return rows.length;
}

/**
 * Record the fetched body, before translation.
 *
 * Deliberately does not touch `image_key`: re-queuing an article re-fetches the
 * source, and an unreachable banner must not discard an image the row has.
 */
export async function saveSource(
  id: string,
  fields: { titleEn: string; contentEn: string },
): Promise<void> {
  await sql(
    `UPDATE articles
     SET title_en = $1, content_en = $2, content_en_chars = $3, updated_at = $4
     WHERE id = $5`,
    [fields.titleEn, fields.contentEn, fields.contentEn.length, new Date().toISOString(), id],
  );
}

/** Publish a translated article. The generated search_en column follows. */
export async function publish(
  id: string,
  fields: {
    titleZh: string;
    contentZh: string;
    model: string;
    gates: unknown;
  },
): Promise<void> {
  const now = new Date().toISOString();
  await sql(
    `UPDATE articles
     SET title_zh = $1, content_zh = $2, status = 'published', model = $3,
         translated_at = $4, last_error = NULL, updated_at = $5
     WHERE id = $6`,
    [fields.titleZh, fields.contentZh, fields.model, now, now, id],
  );
}

/** Give up on an article, keeping the reason. */
export async function reject(
  id: string,
  error: string,
  status: ArticleStatus = "rejected",
): Promise<void> {
  await sql(`UPDATE articles SET status = $1, last_error = $2, updated_at = $3 WHERE id = $4`, [
    status,
    error.slice(0, 900),
    new Date().toISOString(),
    id,
  ]);
}

/** Put a claim back without counting it as an attempt against the article. */
export async function release(id: string, error: string | null): Promise<void> {
  await sql(
    `UPDATE articles SET status = 'pending', last_error = $1, updated_at = $2 WHERE id = $3`,
    [error ? error.slice(0, 900) : null, new Date().toISOString(), id],
  );
}

/** Record the banner key once the bytes are in storage. */
export async function setImageKey(id: string, key: string): Promise<void> {
  await sql(`UPDATE articles SET image_key = $1 WHERE id = $2`, [key, id]);
}
