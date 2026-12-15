/**
 * Query segmentation for search.
 *
 * Chinese has no word boundaries. PostgreSQL's pg_bigm GIN index answers
 * substring (LIKE/ILIKE) queries without a dictionary, so Chinese queries are
 * split into Han runs and Latin runs exactly as the old FTS query parser did:
 * every term must appear in the title or body (AND), and each term matches
 * anywhere in the text (substring). That reproduces bigram-phrase matching
 * without storing an encoded copy of every body.
 *
 * English queries never touch pg_bigm: a stored tsvector column and
 * to_tsquery handle stemming, and a prefix term:* covers plurals — the same
 * role `"word"*` played in the old FTS index.
 */

/** A Han character. Covers the BMP block plus extension A. */
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

const QUERY_TERMS =
  /[A-Za-z0-9][A-Za-z0-9'’._-]*(?:\s+[A-Za-z0-9][A-Za-z0-9'’._-]*)*|[\u3400-\u4dbf\u4e00-\u9fff]+/g;

/**
 * True when a query should be answered by the English tsvector path.
 *
 * The split is by script: a query with no Han character is English. Checking
 * the whole query keeps the decision predictable — a search never mixes two
 * index paths.
 */
export function isLatinQuery(query: string): boolean {
  return !HAN.test(query) && /[A-Za-z0-9]/.test(query);
}

/** The words of a Latin query, lowercased, for highlighting and tsquery. */
export function latinTerms(query: string): string[] {
  return (query.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(Boolean);
}

/**
 * The searchable terms of a query, in order.
 *
 * A Latin run may contain spaces ("HIP 18843" is one designation and stays
 * one term); a Han run is one term. Terms are ANDed by the caller.
 */
export function searchTerms(query: string): string[] {
  return query.trim().match(QUERY_TERMS) ?? [];
}

/** Escape LIKE metacharacters; PostgreSQL's default escape is backslash. */
export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Build the `to_tsquery` expression for an English query.
 *
 * Each word becomes a prefix term so "Thargoid" matches "Thargoids"; words are
 * ANDed. The string is built only from [a-z0-9] and `:*`/` & `, so it is safe
 * to pass as the text argument of to_tsquery('english', $1).
 */
export function englishTsQuery(query: string): string | null {
  const terms = latinTerms(query);
  if (!terms.length) return null;
  return terms.map((w) => `${w}:*`).join(" & ");
}
