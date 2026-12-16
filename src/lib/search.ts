/**
 * Search over the article archive.
 *
 * Two backends, two index strategies, one result shape.
 *
 * **PostgreSQL** (production): Chinese queries use pg_bigm GIN indexes over
 * `ILIKE` substring predicates, so every term must appear in the title or the
 * body. English queries use the generated `search_en` tsvector with prefix
 * `to_tsquery`.
 *
 * **SQLite** (development): there is no pg_bigm and no tsvector, so the
 * D1-era FTS5 indexes are used instead — a bigram index for Chinese and a
 * plain FTS5 index for English. The bigram encoding is restored from this
 * project's history; see `scripts/seed-local.ts`.
 *
 * Snippets are always generated from the stored original text, never from an
 * index: the bigram form is unreadable, so FTS5's own `snippet()` would emit
 * 「【塔族】族打 打算 算攻」.
 */
import { dialect, sql } from "./store.ts";
import { englishTsQuery, isLatinQuery, latinTerms, likePattern, searchTerms } from "./segment.ts";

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

interface EnglishRow {
  id: string;
  published: string;
  title_zh: string;
  title_en: string;
  content_en: string | null;
  score: number;
}

const CONTEXT = 40; // characters of context on each side
const MAX_HITS = 50;

/**
 * Build a readable excerpt around the query terms, marking every hit.
 *
 * Every term is marked, not just the first, because a two-word query is
 * usually an entity plus a context word. The window centres on the earliest
 * match; marks are applied right-to-left so inserting a tag cannot shift
 * positions still to be processed.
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

  const first = hits[0]!;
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
 * Chinese and English take separate paths because they search different
 * columns with different matching rules; the result sets are not merged.
 */
export async function search(query: string): Promise<SearchHit[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  if (isLatinQuery(trimmed)) return searchEnglish(trimmed);
  return searchChinese(trimmed);
}

/**
 * Chinese (or mixed-script) search: every term must appear in title or body.
 *
 * pg_bigm indexes answer the ILIKE '%term%' predicates; the OR inside a term
 * means a single term can hit either column. Ordering puts title hits first,
 * then newest — a simpler, stable ranking than FTS5 bm25.
 */
async function searchChinese(trimmed: string): Promise<SearchHit[]> {
  const terms = searchTerms(trimmed);
  if (!terms.length) return [];

  if (dialect() === "sqlite") {
    return searchChineseFts(trimmed, terms);
  }

  const params = terms.map(likePattern);
  const perTerm = terms
    .map((_, i) => `(title_zh ILIKE $${i + 1} OR content_zh ILIKE $${i + 1})`)
    .join(" AND ");
  const titleHit = terms.map((_, i) => `title_zh ILIKE $${i + 1}`).join(" OR ");
  const limitParam = `$${terms.length + 1}`;

  const rows = await sql<Row>(
    `SELECT id, published, title_zh, title_en, content_zh,
            CASE WHEN ${titleHit} THEN 0 ELSE 1 END AS score
     FROM articles
     WHERE status = 'published' AND ${perTerm}
     ORDER BY score, published DESC, id
     LIMIT ${limitParam}`,
    [...params, MAX_HITS],
  );
  return rows.map((r) => ({ ...toHit(r), snippet: makeSnippet(r.content_zh, terms) }));
}

/**
 * Chinese search against the local bigram index.
 *
 * The query's terms are encoded into bigram phrases, so each term's
 * characters must appear adjacent — the same precision the PostgreSQL
 * substring search has, because a substring is also contiguous.
 *
 * A single Han character cannot be matched by a bigram index, so such a query
 * falls back to a LIKE scan. The table is a few thousand rows and the scan
 * takes single-digit milliseconds, which is the right trade against silently
 * returning nothing.
 */
async function searchChineseFts(trimmed: string, terms: string[]): Promise<SearchHit[]> {
  const single = terms.some((t) => t.length === 1 && /[㐀-䶿一-鿿]/.test(t));

  if (single) {
    const pattern = `%${trimmed.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await sql<Row>(
      `SELECT id, published, title_zh, title_en, content_zh,
              CASE WHEN title_zh LIKE $1 ESCAPE '\\' THEN 0 ELSE 1 END AS score
       FROM articles
       WHERE status = 'published'
         AND (content_zh LIKE $1 ESCAPE '\\' OR title_zh LIKE $1 ESCAPE '\\')
       ORDER BY score, published DESC, id
       LIMIT $2`,
      [pattern, MAX_HITS],
    );
    return rows.map((r) => ({ ...toHit(r), snippet: makeSnippet(r.content_zh, terms) }));
  }

  const expr = encodeFtsQuery(terms);
  if (!expr) return [];

  const rows = await sql<Row>(
    `SELECT a.id, a.published, a.title_zh, a.title_en, a.content_zh,
            bm25(articles_fts, 0, 5.0, 1.0) AS score
     FROM articles_fts f
     JOIN articles a ON a.id = f.id
     WHERE articles_fts MATCH $1 AND a.status = 'published'
     ORDER BY score
     LIMIT $2`,
    [expr, MAX_HITS],
  );
  return rows.map((r) => ({ ...toHit(r), snippet: makeSnippet(r.content_zh, terms) }));
}

/**
 * Encode query terms as FTS5 phrases.
 *
 * Each term becomes a quoted phrase of its bigrams, so the characters must
 * appear adjacent. Terms are ANDed.
 */
function encodeFtsQuery(terms: string[]): string | null {
  const phrases: string[] = [];
  for (const term of terms) {
    const encoded = encodeBigram(term);
    if (!encoded) continue;
    phrases.push(`"${encoded.replace(/"/g, '""')}"`);
  }
  return phrases.length ? phrases.join(" AND ") : null;
}

/**
 * Encode text into bigram tokens.
 *
 * Adjacent Han pairs, and whole Latin runs lowercased. Punctuation is kept as
 * its own token so a phrase cannot match across it.
 */
export function encodeBigram(text: string): string {
  const out: string[] = [];
  for (const m of text.matchAll(/[㐀-䶿一-鿿]+|[A-Za-z0-9][A-Za-z0-9'’._-]*|[^\s]/g)) {
    const run = m[0];
    if (/[㐀-䶿一-鿿]/.test(run)) {
      if (run.length === 1) out.push(run);
      else for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
      continue;
    }
    out.push(run.toLowerCase());
  }
  return out.join(" ");
}

/**
 * English search over the generated tsvector, with prefix matching.
 *
 * Rows still come from `articles`; the snippet is highlighted on the English
 * body because the Chinese rendering may not contain the query at all.
 */
async function searchEnglish(query: string): Promise<SearchHit[]> {
  const terms = latinTerms(query);

  if (dialect() === "sqlite") {
    const expr = terms.map((w) => `"${w.replace(/"/g, '""')}"*`).join(" AND ");
    if (!expr) return [];
    const rows = await sql<EnglishRow>(
      `SELECT a.id, a.published, a.title_zh, a.title_en, a.content_en,
              bm25(en_fts, 0, 5.0, 1.0) AS score
       FROM en_fts f
       JOIN articles a ON a.id = f.id
       WHERE en_fts MATCH $1 AND a.status = 'published'
       ORDER BY score
       LIMIT $2`,
      [expr, MAX_HITS],
    );
    return rows.map((r) => ({
      id: r.id,
      published: r.published,
      titleZh: r.title_zh,
      titleEn: r.title_en,
      score: r.score,
      snippet: makeSnippet(r.content_en ?? "", terms),
    }));
  }

  const expr = englishTsQuery(query);
  if (!expr) return [];

  const rows = await sql<EnglishRow>(
    `SELECT id, published, title_zh, title_en, content_en,
            ts_rank(search_en, to_tsquery('english', $1)) AS score
     FROM articles
     WHERE status = 'published' AND search_en @@ to_tsquery('english', $1)
     ORDER BY score DESC, published DESC, id
     LIMIT $2`,
    [expr, MAX_HITS],
  );

  return rows.map((r) => ({
    id: r.id,
    published: r.published,
    titleZh: r.title_zh,
    titleEn: r.title_en,
    score: r.score,
    snippet: makeSnippet(r.content_en ?? "", terms),
  }));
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
