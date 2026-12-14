/**
 * The work queue, in D1.
 *
 * There is no separate queue service. Frontier publishes an article every three
 * or four days, so the entire queue is "rows whose status is pending" — one
 * indexed `SELECT` and one `UPDATE`. A Cloudflare Queue would add a binding, a
 * consumer handler and a dead-letter path to schedule work that arrives less
 * often than the cron that looks for it.
 *
 * The `articles` table is already the queue, because it already had to track
 * status: the site only ever shows `published` rows, so an article discovered
 * but not yet translated simply exists in a different state.
 *
 * Status transitions:
 *
 *   pending ──claim──> translating ──ok──> published
 *      ↑                    │
 *      └─────retry──────────┤
 *                           └──exhausted──> rejected
 *
 * A row left in `translating` is a worker that died mid-article. `reclaimStale`
 * returns those to `pending` after an hour, which is what makes the pipeline
 * self-healing without a dead-letter queue.
 */

import { encodeIndex } from "../segment.ts";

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
 * Insert a discovered article, doing nothing if it is already known.
 *
 * `title_en` and `published` come from the feed so a row can be listed before its
 * body is fetched. `content_en_chars` is NOT NULL and 0 is the honest value: no
 * body has been seen yet.
 */
export async function enqueue(
  db: D1Database,
  items: { url: string; title: string; published: string }[],
): Promise<number> {
  if (items.length === 0) return 0;
  const now = new Date().toISOString();

  // Bare ON CONFLICT DO NOTHING rather than ON CONFLICT(url): the id is also
  // unique, and a URL Frontier has reused under a new slug would otherwise fail
  // the statement and lose the whole pass instead of the one row.
  const statements = items.map((item) =>
    db
      .prepare(
        `INSERT INTO articles (id, url, published, title_en, content_en_chars, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, 'pending', ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .bind(slugOf(item.url), item.url, item.published, item.title, now, now),
  );

  // `batch` is one round trip and one implicit transaction; the per-statement
  // results give the count actually inserted.
  const results = await db.batch(statements);
  return results.reduce((sum, r) => sum + (r.meta.changes ?? 0), 0);
}

/** The highest `published` date the archive knows, or null when empty. */
export async function newestPublished(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare(`SELECT max(published) AS p FROM articles`)
    .first<{ p: string | null }>();
  return row?.p ?? null;
}

/**
 * Claim the next article to work on.
 *
 * Claiming is a single conditional UPDATE rather than a SELECT followed by an
 * UPDATE: two invocations overlapping (a cron that fired while the previous one
 * was still translating) would otherwise both read the same pending row.
 */
export async function claimNext(db: D1Database): Promise<QueuedArticle | null> {
  const row = await db
    .prepare(
      `SELECT id, url, published, title_en AS titleEn, attempts
       FROM articles WHERE status = 'pending'
       ORDER BY published DESC LIMIT 1`,
    )
    .first<QueuedArticle>();
  if (!row) return null;

  const now = new Date().toISOString();
  const updated = await db
    .prepare(
      `UPDATE articles SET status = 'translating', attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .bind(now, row.id)
    .run();

  // Lost the race: another invocation claimed it between the SELECT and the
  // UPDATE. Not an error — there is simply nothing for this one to do.
  if (!updated.meta.changes) return null;
  return { ...row, attempts: row.attempts + 1 };
}

const STALE_MS = 60 * 60 * 1000;

/**
 * Return abandoned claims to the queue.
 *
 * A Worker killed mid-article leaves its row in `translating` with no one to
 * finish it. Nothing else in the system would ever move it, so the pipeline
 * would slowly accumulate invisible articles — the worst kind of failure,
 * because the site keeps working and only the archive slowly falls behind.
 */
export async function reclaimStale(db: D1Database): Promise<number> {
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();
  const res = await db
    .prepare(
      `UPDATE articles SET status = 'pending', last_error = 'reclaimed after a stale claim', updated_at = ?
       WHERE status = 'translating' AND updated_at < ?`,
    )
    .bind(new Date().toISOString(), cutoff)
    .run();
  return res.meta.changes ?? 0;
}

/**
 * Record the fetched body, before translation.
 *
 * Deliberately does not touch `image_key`. Re-queuing an article to re-translate
 * it re-fetches the source too, and if the banner happens to be unreachable at
 * that moment, writing null here would discard an image the row already has.
 * The key is set separately, only once the bytes are actually in R2.
 */
export async function saveSource(
  db: D1Database,
  id: string,
  fields: { titleEn: string; contentEn: string },
): Promise<void> {
  await db
    .prepare(
      `UPDATE articles
       SET title_en = ?, content_en = ?, content_en_chars = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(fields.titleEn, fields.contentEn, fields.contentEn.length, new Date().toISOString(), id)
    .run();
}

/** Publish a translated article, in both the base table and the FTS index. */
export async function publish(
  db: D1Database,
  id: string,
  fields: {
    titleZh: string;
    contentZh: string;
    model: string;
    gates: unknown;
  },
): Promise<void> {
  const now = new Date().toISOString();

  // The FTS row goes first. FTS5 reads the old row to work out which index
  // entries to remove; updating the base table first leaves it looking at the
  // new values and corrupts the virtual table with SQLITE_CORRUPT_VTAB.
  await db.prepare(`DELETE FROM articles_fts WHERE id = ?`).bind(id).run();

  await db
    .prepare(
      `UPDATE articles
       SET title_zh = ?, content_zh = ?, status = 'published', model = ?,
           translated_at = ?, last_error = NULL, updated_at = ?
       WHERE id = ?`,
    )
    .bind(fields.titleZh, fields.contentZh, fields.model, now, now, id)
    .run();

  const row = await db
    .prepare(`SELECT title_zh AS t, content_zh AS c FROM articles WHERE id = ?`)
    .bind(id)
    .first<{ t: string; c: string }>();
  if (!row) return;

  await db
    .prepare(`INSERT INTO articles_fts (id, title_seg, body_seg) VALUES (?, ?, ?)`)
    .bind(id, encodeIndex(row.t), encodeIndex(row.c))
    .run();

  // The English original is already in the row — it arrived with the body, not
  // with the translation — so the English index is filled from the base table
  // rather than from a parameter, and it keeps working for a re-publish.
  const en = await db
    .prepare(`SELECT title_en AS t, content_en AS c FROM articles WHERE id = ?`)
    .bind(id)
    .first<{ t: string; c: string }>();
  if (!en) return;

  await db.prepare(`DELETE FROM en_fts WHERE id = ?`).bind(id).run();
  await db
    .prepare(`INSERT INTO en_fts (id, title_en, body_en) VALUES (?, ?, ?)`)
    .bind(id, en.t, en.c ?? "")
    .run();
}

/** Give up on an article, keeping the reason. */
export async function reject(
  db: D1Database,
  id: string,
  error: string,
  status: ArticleStatus = "rejected",
): Promise<void> {
  await db
    .prepare(`UPDATE articles SET status = ?, last_error = ?, updated_at = ? WHERE id = ?`)
    .bind(status, error.slice(0, 900), new Date().toISOString(), id)
    .run();
}

/** Put a claim back without counting it as an attempt against the article. */
export async function release(db: D1Database, id: string, error: string | null): Promise<void> {
  await db
    .prepare(`UPDATE articles SET status = 'pending', last_error = ?, updated_at = ? WHERE id = ?`)
    .bind(error ? error.slice(0, 900) : null, new Date().toISOString(), id)
    .run();
}
