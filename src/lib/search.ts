/**
 * Search over the article archive.
 *
 * The index stores bigram-encoded text (see segment.ts), which is unsearchable
 * but is never read back: results are fetched from `articles` and snippets are
 * built from the original Chinese. That is the reason bodies live twice.
 */
import {
  encodeEnglishQuery,
  encodeIndex,
  encodeQuery,
  isLatinQuery,
  latinTerms,
  needsLikeFallback,
} from "./segment.ts";

export interface SearchHit {
  id: string;
  published: string;
  titleZh: string;
  titleEn: string;
  /** Original text around the match, with the matched run wrapped in <mark>. */
  snippet: string;
  score: number;
}

interface Row {
  id: string;
  published: string;
  title_zh: string;
  title_en: string;
  content_zh: string;
  score: number;
}

const CONTEXT = 40; // characters of context on each side
const MAX_HITS = 50;

/**
 * Build a readable excerpt around the query terms, marking every hit.
 *
 * Cannot use FTS5's snippet(): the indexed text is bigrams, so it would emit
 * 「【塔族】族打 打算 算攻」. Highlighting therefore happens here, on the原文.
 *
 * Every term is marked, not just the first, because a two-word query is
 * usually an entity plus a context word (「参议员 帕特雷乌斯」) and only
 * showing one of them makes it hard to see why a result matched.
 *
 * The window centres on the earliest match. Marks are applied right-to-left so
 * inserting a tag cannot shift positions that are still to be processed.
 */
export function makeSnippet(text: string, terms: string[]): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!terms.length) return flat.slice(0, CONTEXT * 2);

  type Hit = { start: number; end: number };
  const hits: Hit[] = [];
  const lower = flat.toLowerCase();
  for (const term of terms) {
    const needle = term.toLowerCase();
    let from = 0;
    while (hits.length < 20) {
      const idx = lower.indexOf(needle, from);
      if (idx < 0) break;
      hits.push({ start: idx, end: idx + term.length });
      from = idx + term.length;
    }
  }
  if (!hits.length) return flat.slice(0, CONTEXT * 2);

  hits.sort((a, b) => a.start - b.start);

  const first = hits[0];
  const start = Math.max(0, first.start - CONTEXT);
  const end = Math.min(flat.length, first.end + CONTEXT);

  const visible = hits.filter((h) => h.start >= start && h.end <= end);
  // Merge overlapping ranges so nested terms (「帝国」 inside 「帝国内战」) do not
  // produce crossed tags, which browsers render as literal text.
  const merged: Hit[] = [];
  for (const h of visible) {
    const last = merged[merged.length - 1];
    if (last && h.start <= last.end) last.end = Math.max(last.end, h.end);
    else merged.push({ ...h });
  }

  let out = flat.slice(start, end);
  const offset = start;
  for (const h of [...merged].reverse()) {
    const a = h.start - offset;
    const b = h.end - offset;
    out = `${out.slice(0, a)}<mark>${out.slice(a, b)}</mark>${out.slice(b)}`;
  }

  return `${start > 0 ? "…" : ""}${out}${end < flat.length ? "…" : ""}`;
}

/**
 * Run a search.
 *
 * Two paths. Bigram-encoded phrases cover multi-character queries and are the
 * normal case. A query containing a single Han character cannot match a bigram
 * index at all — a one-character phrase is not representable — so it falls back
 * to a LIKE scan. That is acceptable here because the table is small (a few
 * thousand rows, single-digit milliseconds unsorted) and because the
 * alternative is silently returning nothing.
 */
export async function search(db: D1Database, query: string): Promise<SearchHit[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const terms =
    trimmed.match(
      /[A-Za-z0-9][A-Za-z0-9'’._-]*(?:\s+[A-Za-z0-9][A-Za-z0-9'’._-]*)*|[\u3400-\u4dbf\u4e00-\u9fff]+/g,
    ) ?? [];

  // English goes to its own index. The two indexes cannot be merged into one
  // result list: bm25 scores are computed per index and are not comparable
  // across them, so mixing would need a normalisation nobody can justify.
  if (isLatinQuery(trimmed)) return searchEnglish(db, trimmed);

  if (needsLikeFallback(trimmed)) {
    const rows = await likeScan(db, trimmed, terms);
    return rows.map((r) => ({ ...toHit(r), snippet: makeSnippet(r.content_zh, terms) }));
  }

  const expr = encodeQuery(trimmed);
  if (!expr) return [];

  // Column weights must match the order declared in the schema: title 5x body.
  const { results } = await db
    .prepare(
      `SELECT a.id, a.published, a.title_zh, a.title_en, a.content_zh,
              bm25(articles_fts, 0, 5.0, 1.0) AS score
       FROM articles_fts f
       JOIN articles a ON a.id = f.id
       WHERE articles_fts MATCH ? AND a.status = 'published'
       ORDER BY score
       LIMIT ?`,
    )
    .bind(expr, MAX_HITS)
    .all<Row>();

  return (results ?? []).map((r) => ({ ...toHit(r), snippet: makeSnippet(r.content_zh, terms) }));
}

/**
 * Search the English originals.
 *
 * Separate from the Chinese path because the index is a different table with a
 * different tokenization, and because the snippet has to come from
 * `content_en` rather than `content_zh` — the match is on the original, so the
 * Chinese rendering has no reason to contain the query at all.
 *
 * Rows still come from `articles`, so the visibility predicate and the display
 * fields stay the single source they are everywhere else.
 */
async function searchEnglish(db: D1Database, query: string): Promise<SearchHit[]> {
  const expr = encodeEnglishQuery(query);
  if (!expr) return [];

  const { results } = await db
    .prepare(
      `SELECT a.id, a.published, a.title_zh, a.title_en, a.content_zh,
              bm25(en_fts, 0, 5.0, 1.0) AS score
       FROM en_fts f
       JOIN articles a ON a.id = f.id
       WHERE en_fts MATCH ? AND a.status = 'published'
       ORDER BY score
       LIMIT ?`,
    )
    .bind(expr, MAX_HITS)
    .all<Row>();

  // Highlight on the English body, which is what was searched.
  const { results: bodies } = await db
    .prepare(
      `SELECT id, content_en FROM articles
       WHERE id IN (${(results ?? []).map(() => "?").join(", ") || "NULL"})`,
    )
    .bind(...(results ?? []).map((r) => r.id))
    .all<{ id: string; content_en: string }>();

  const byId = new Map((bodies ?? []).map((r) => [r.id, r.content_en]));
  const terms = latinTerms(query);

  return (results ?? []).map((r) => ({
    ...toHit(r),
    snippet: makeSnippet(byId.get(r.id) ?? "", terms),
  }));
}

async function likeScan(db: D1Database, query: string, _terms: string[]): Promise<Row[]> {
  const pattern = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const { results } = await db
    .prepare(
      `SELECT id, published, title_zh, title_en, content_zh,
              CASE WHEN title_zh LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END AS score
       FROM articles
       WHERE status = 'published'
         AND (content_zh LIKE ? ESCAPE '\\' OR title_zh LIKE ? ESCAPE '\\')
       ORDER BY score, published DESC
       LIMIT ?`,
    )
    .bind(pattern, pattern, pattern, MAX_HITS)
    .all<Row>();
  return results ?? [];
}

function toHit(r: Row): Omit<SearchHit, "snippet"> {
  return {
    id: r.id,
    published: r.published,
    titleZh: r.title_zh,
    titleEn: r.title_en,
    score: r.score,
  };
}

/**
 * Insert or replace one article, keeping the FTS index in step.
 *
 * The delete-then-insert order is not stylistic. FTS5 reads the old row to work
 * out which index entries to remove; updating the base table first leaves it
 * looking at the new values and corrupts the virtual table with
 * SQLITE_CORRUPT_VTAB. So the index row goes first, always.
 */
export async function upsertArticle(
  db: D1Database,
  a: {
    id: string;
    url: string;
    published: string;
    titleEn: string;
    titleZh: string;
    contentZh: string;
    /** The Frontier original. Indexed separately for English search. */
    contentEn?: string | null;
    contentEnChars: number;
    imageKey?: string | null;
    status?: string;
    model?: string | null;
  },
): Promise<void> {
  const now = new Date().toISOString();

  await db.prepare(`DELETE FROM articles_fts WHERE id = ?`).bind(a.id).run();

  await db
    .prepare(
      `INSERT INTO articles
         (id, url, published, title_en, title_zh, content_zh, content_en_chars,
          image_key, status, model, translated_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title_en = excluded.title_en,
         title_zh = excluded.title_zh,
         content_zh = excluded.content_zh,
         content_en_chars = excluded.content_en_chars,
         image_key = excluded.image_key,
         status = excluded.status,
         model = excluded.model,
         translated_at = excluded.translated_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      a.id,
      a.url,
      a.published,
      a.titleEn,
      a.titleZh,
      a.contentZh,
      a.contentEnChars,
      a.imageKey ?? null,
      a.status ?? "published",
      a.model ?? null,
      a.model ? now : null,
      now,
      now,
    )
    .run();

  await db
    .prepare(`INSERT INTO articles_fts (id, title_seg, body_seg) VALUES (?, ?, ?)`)
    .bind(a.id, encodeIndex(a.titleZh), encodeIndex(a.contentZh))
    .run();

  // The English index, same delete-then-insert order and for the same reason.
  await db.prepare(`DELETE FROM en_fts WHERE id = ?`).bind(a.id).run();
  await db
    .prepare(`INSERT INTO en_fts (id, title_en, body_en) VALUES (?, ?, ?)`)
    .bind(a.id, a.titleEn, a.contentEn ?? "")
    .run();
}
