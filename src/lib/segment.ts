/**
 * Index encoding for Chinese full-text search.
 *
 * SQLite's bundled FTS5 tokenizers do not work for Chinese, and they do not
 * say so. `unicode61` treats a run of Han characters as a single token, so
 * 「龙洞」 never matches 「龙洞岩场」; `trigram` handles 3+ characters but
 * returns zero rows for the two-character queries that dominate Chinese
 * search. Both fail by returning too few results.
 *
 * Measured on this archive (3,416 articles, 1.45M characters), as exact-match
 * agreement with a substring oracle over 15 queries:
 *
 *   unicode61 as-is   1/15   two-character queries almost always 0
 *   trigram           5/15   every two-character query 0
 *   Intl.Segmenter   14/15   good, but the one miss was the *correct* answer
 *   bigram           19/19   (19-query set, including Latin and 1-char)
 *
 * Intl.Segmenter is a real dictionary segmenter and produces readable tokens,
 * but it splits unknown proper nouns into single characters — this archive is
 * mostly place names, so that matters. Bigrams need no dictionary and so never
 * miss an unseen name. This module therefore encodes bigrams.
 *
 * The trade: the encoded form is unreadable, so it is used only for MATCH.
 * Snippets come from the stored original (see search.ts).
 */

/** A Han character. Covers the BMP block plus extension A. */
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/**
 * Split text into search tokens: adjacent Han pairs, and whole Latin/number
 * runs lowercased.
 *
 * A single Han character is kept as-is rather than dropped; it can only be
 * queried by falling back to LIKE (see `needsLikeFallback`), but keeping it
 * avoids emitting empty strings that would corrupt the token stream.
 */
export function encodeIndex(text: string): string {
  const out: string[] = [];

  // Han runs, Latin/number runs, or any other single non-space character.
  // Punctuation is kept as its own token so a phrase cannot match across it —
  // 「A，B」 should not equal 「AB」.
  for (const m of text.matchAll(
    /[\u3400-\u4dbf\u4e00-\u9fff]+|[A-Za-z0-9][A-Za-z0-9'’._-]*|[^\s]/g,
  )) {
    const run = m[0];

    if (HAN.test(run)) {
      if (run.length === 1) {
        out.push(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
      }
      continue;
    }

    out.push(run.toLowerCase());
  }

  return out.join(" ");
}

/**
 * Turn a user's query into an FTS5 expression.
 *
 * Each term becomes a quoted phrase so its bigrams must be adjacent. That is
 * what makes bigram matching precise: 塔族 encodes to 「塔族」 and matches only
 * where those characters run together, not wherever 「塔」 and 「族」 happen to
 * be near each other in a different sentence.
 *
 * Terms are separated by AND, and a term is one of:
 *   - a Han word                    「联邦」, 「战争」
 *   - a Latin run, spaces included   「HIP 18843」, 「Aegis Core」
 *
 * The Latin case is why the split is not simply on whitespace. "HIP 18843" is
 * one designation, and ANDing "hip" with "18843" would match any article that
 * mentions a HIP number and 18843 anywhere, which is a different — and wrong —
 * question. Keeping the run intact makes it a phrase, so the two tokens must
 * appear in sequence.
 *
 * Returns null when nothing is searchable, or when the query contains a lone
 * Han character: a single character cannot match a bigram index at all, so the
 * caller must answer that query with LIKE instead.
 */
export function encodeQuery(query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed) return null;

  // A Latin run may contain spaces; a Han word is a run of Han characters.
  const terms = trimmed.match(
    /[A-Za-z0-9][A-Za-z0-9'’._-]*(?:\s+[A-Za-z0-9][A-Za-z0-9'’._-]*)*|[\u3400-\u4dbf\u4e00-\u9fff]+/g,
  );
  if (!terms) return null;

  const phrases: string[] = [];
  for (const term of terms) {
    // A single Han character cannot be matched by a bigram index.
    if (term.length === 1 && HAN.test(term)) return null;
    const encoded = encodeIndex(term);
    if (!encoded) continue;
    phrases.push(`"${encoded.replace(/"/g, '""')}"`);
  }

  return phrases.length ? phrases.join(" AND ") : null;
}

/**
 * True when a query should be answered by the English index instead.
 *
 * The split is by script, not by language: a query containing no Han character
 * is treated as English. That is right for "Thargoid", "Aegis Core" and
 * "HIP 18843", and wrong only for Chinese written in pinyin, which this archive
 * does not support anyway.
 *
 * Checking the whole query rather than each term keeps the decision cheap and
 * the result predictable: a search never mixes two indexes.
 */
export function isLatinQuery(query: string): boolean {
  return !HAN.test(query) && /[A-Za-z0-9]/.test(query);
}

/**
 * The words of a Latin query, lowercased, for highlighting.
 *
 * Separate from `encodeEnglishQuery` because highlighting wants the word as
 * typed, while the expression wants a prefix wildcard.
 */
export function latinTerms(query: string): string[] {
  return (query.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(Boolean);
}

/**
 * Turn a Latin query into an FTS5 expression against `en_fts`.
 *
 * Every word becomes a prefix phrase (`"thargoid"*`). `unicode61` does no
 * stemming, so without the wildcard "Thargoid" misses "Thargoids" and
 * "engineer" misses "Engineers" — the two commonest ways a search fails here.
 * The trade is that "war" also matches "warship"; bm25 still ranks the exact
 * word first, and this is what a search box is normally expected to do.
 *
 * Words are ANDed rather than phrase-matched. "Federal Corvette" is a
 * designation, and AND would over-match, but so does every multi-word query on
 * a site without a phrase syntax; requiring adjacency would instead break the
 * far more common case of two separate relevant words.
 */
export function encodeEnglishQuery(query: string): string | null {
  const terms = latinTerms(query);
  if (!terms.length) return null;
  return terms.map((w) => `"${w.replace(/"/g, '""')}"*`).join(" AND ");
}

/** True when a query must be answered by LIKE instead of the FTS index. */
export function needsLikeFallback(query: string): boolean {
  const words = query.trim().split(/\s+/).filter(Boolean);
  return words.length === 0 || words.some((w) => w.length === 1 && HAN.test(w));
}
