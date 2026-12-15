/**
 * Search over the article archive.
 *
 * Chinese queries use pg_bigm GIN indexes over ILIKE substring matches; English
 * queries use the generated `search_en` tsvector. Snippets are always generated
 * from the stored original text, never from an index.
 */
import { sql } from "./pg.ts";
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
 * English search over the generated tsvector, with prefix matching.
 *
 * Rows still come from `articles`; the snippet is highlighted on the English
 * body because the Chinese rendering may not contain the query at all.
 */
async function searchEnglish(query: string): Promise<SearchHit[]> {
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

  const terms = latinTerms(query);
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
