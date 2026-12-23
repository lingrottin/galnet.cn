/**
 * Protected spans: galaxy designations that must survive translation verbatim.
 *
 * Copied from the archive crawler's `translate/protect.ts` — the rules were
 * tuned against the whole corpus and there is no reason for the automated
 * pipeline to diverge from the harness that produced the other 3,416 articles.
 *
 * The hard part is not finding codes, it is NOT protecting ordinary prose. A
 * bare "Lugh 6" is a designation; "Type 9" is a ship (translated, 9 式…);
 * "December 3300" is a date. Everything matched here is cross-checked against
 * the glossary and a stoplist before it counts as protected.
 */

export interface ProtectedSpan {
  text: string;
  kind: "sector-code" | "catalogue" | "numbered-system" | "coordinate";
}

/**
 * Galaxy sector coordinates: "Pleiades Sector IR-W d1-55", "Col 285 Sector IX-T d3-43".
 * The inner token is a compact star-map code; "Sector" is a real word but stays.
 */
const SECTOR_CODE =
  /\b(?:[A-Z][A-Za-z'’-]+(?:\s+[A-Z][A-Za-z'’-]+)?)\s+Sector\s+[A-Z]{2,3}[-\s][A-Z]?(?:\d|[a-z]\d)(?:[-\s][a-z]?\d+)?\b|\b[A-Z]{2,3}[-\s][A-Z]{1,2}[a-z]?\s+[a-z][0-9]+-[0-9]+\b/g;

/**
 * Star catalogue designations.
 *
 * HIP/LHS/LTT/HR/Gliese take a bare number: "HIP 18843", "Gliese 868".
 * BD/CD/CPD take a two-part form where the SECOND part matters and is easy to
 * truncate: "BD-02 4304", "BD-18 394", "CD-52 9".
 */
const CATALOGUE_BD = /\b(?:BD|CD|CPD)[-\s]\d{1,3}[\s-]\d{1,5}\b/g;
const CATALOGUE =
  /\b(?:HIP|LHS|LTT|HR|HD|Gliese|GJ|IC|NGC|Synuefe|Pru|Swoi|Blu|Wregoe|Sifi|Bleia|Eol|Prua)[-\s]?\d[\w-]*\b/g;

/**
 * "Lugh 6", "Talos 2" — a planet-body designation.
 *
 * The separator is [^\S\n] (horizontal whitespace) rather than \s: \s matches
 * newlines, so a paragraph break used to bridge two tokens into one
 * designation. The number stops at three digits because four-digit numbers are
 * overwhelmingly years and quantities.
 */
const NUMBERED_SYSTEM =
  /\b([A-Z][a-z]{2,}(?:[^\S\n]+[A-Z][a-z]{2,})?|[A-Z]{2,}(?:[^\S\n]+[A-Z][a-z]{2,})?)[^\S\n]+([1-9]\d{0,2})\b(?!\s*(?:式|型|级|%|\.\d))/g;

/** Stems that form numbered phrases but are not places. */
const NOT_PLACE = new Set([
  "type",
  "core",
  "temp",
  "state",
  "group",
  "class",
  "level",
  "grade",
  "phase",
  "stage",
  "mark",
  "part",
  "chapter",
  "book",
  "issue",
  "volume",
  "series",
  "united",
  "allied",
  "independent",
  "imperial",
  "federal",
  "alliance",
  "the",
  "community",
  "goal",
  "galactic",
  "news",
  "week",
  "weekly",
  "report",
  "update",
  "sector",
  "system",
  "station",
  "planet",
  "moon",
  "star",
  "port",
  "outpost",
  "centauri",
  "sol",
  "earth",
  "mars",
  "luna",
  "titan",
  "gateway",
  "orbit",
  // Sentence-initial adverbs and quantifiers. "Roughly 125 billion residents"
  // is prose, not the system "Roughly 125".
  "roughly",
  "nearly",
  "about",
  "around",
  "almost",
  "some",
  "over",
  "under",
  "approximately",
  "estimated",
  "total",
  "another",
  "other",
  "only",
  "just",
  "more",
  "less",
  "than",
  "each",
  "every",
  "both",
  "few",
  "many",
  "since",
  "after",
  "before",
  "during",
  "within",
  "from",
  "until",
  "by",
  "these",
  "this",
  "that",
  "those",
  "there",
  "their",
  "its",
  "his",
  "her",
  // Numbered phrases that are prose structure rather than names: "The 9 systems
  // chosen", "Rank 1: Edmund Mahon", "After 3 weeks".
  "rank",
  "ranked",
  "wave",
  "round",
  "leg",
  "day",
  "week",
  "month",
  "year",
  "hour",
  "minute",
  "second",
  "time",
  "times",
  "percent",
]);

/** "1,234 CR"? no — coordinates like "b1ba", "b2-4". */
const COORDINATE = /\b[a-d]\d(?:[-\s]?[a-z]\d?)?\b/g;

/** Never protect these even if a pattern matches. */
const STOP = new Set([
  "type",
  "core",
  "temp",
  "state",
  "group",
  "class",
  "level",
  "grade",
  "phase",
  "stage",
  "mark",
  "part",
  "chapter",
  "book",
  "issue",
  "volume",
  "series",
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  "community",
  "goal",
  "galactic",
  "news",
  "week",
  "weekly",
  "report",
  "update",
]);

/** Designations the translator must reproduce exactly. */
export function findProtectedSpans(text: string, lookup: Record<string, string>): ProtectedSpan[] {
  const out = new Map<string, ProtectedSpan>();
  const add = (raw: string, kind: ProtectedSpan["kind"]): void => {
    const value = raw.trim();
    if (value.length < 4) return;
    const lower = value.toLowerCase();
    if (STOP.has(lower)) return;
    // A glossary term is translated, not protected (e.g. Type-9 is 9 式运输舰).
    if (lookup[value]) return;
    if (!out.has(value)) out.set(value, { text: value, kind });
  };

  for (const m of text.matchAll(SECTOR_CODE)) add(m[0], "sector-code");
  for (const m of text.matchAll(CATALOGUE_BD)) add(m[0], "catalogue");
  for (const m of text.matchAll(CATALOGUE)) add(m[0], "catalogue");

  for (const m of text.matchAll(NUMBERED_SYSTEM)) {
    const candidate = m[0];
    const stem = (m[1] ?? "").split(/\s+/)[0].toLowerCase();
    if (NOT_PLACE.has(stem) || STOP.has(stem)) continue;
    add(candidate, "numbered-system");
  }

  for (const m of text.matchAll(COORDINATE)) add(m[0], "coordinate");

  // Drop spans contained in a longer one.
  const spans = [...out.values()].sort((a, b) => b.text.length - a.text.length);
  const kept: ProtectedSpan[] = [];
  for (const span of spans) {
    if (kept.some((k) => k.text.includes(span.text))) continue;
    kept.push(span);
  }
  return kept;
}
