/**
 * Glossary term matching for the reader.
 *
 * The translation harness used the glossary forwards: English term in, Chinese
 * rendering out. Here it runs backwards — scan the Chinese body for renderings,
 * then show what the English was. That is what lets a reader who does not know
 * the game look up "塔族" and learn it is a Thargoid.
 *
 * The matching is deliberately not a naive global regex over every term.
 * Measured on the current glossary there are 77 substring pairs (帝国 ⊂ 帝国参议院,
 * 塔族 ⊂ 塔族探测器, …), so an unscoped scan marks the inner term inside the
 * outer one and produces nested or overlapping underlines. Longest-first
 * matching with a consumed-mask fixes that: once 帝国参议院 is claimed, 帝国 cannot
 * also claim the same characters. The mask is per character, not per match, so a
 * shorter term can still match elsewhere in the same paragraph.
 */

export interface GlossaryTerm {
  term: string;
  zh: string;
  category: string;
  aliases?: string[];
  articles?: number;
}

export interface Match {
  /** Character offset into the scanned text. */
  start: number;
  end: number;
  zh: string;
  /** Every English form that renders as this Chinese, canonical first. */
  en: string[];
  category: string;
}

export interface GlossaryIndex {
  /** Longest first, so the mask always claims the widest term. */
  entries: { zh: string; en: string[]; category: string }[];
  /** Latin-identical entries: no underline, since the reader can already read them. */
  opaque: Set<string>;
}

/**
 * Categories worth underlining.
 *
 * This is a reader-facing judgement, not a completeness one. The glossary
 * holds 25 jargon entries like starport → 星港 and credit → 信用点 — ordinary
 * nouns that any player already knows, and underlining them would put a dotted
 * line under half the body text. What actually needs explaining is the proper
 * nouns: who the Thargoids are, what Aegis is, which Pleiades.
 *
 * Titles (Commander, Senator) are excluded too. They read as ordinary words in
 * a sentence — 「参议员帕特雷乌斯」 — and marking every one is noise rather than
 * help.
 */
const ANNOTATED = new Set([
  "species",
  "organisation",
  "faction",
  "place",
  "ship",
  "technology",
  "person",
]);

/**
 * Build the reverse index.
 *
 * A Chinese rendering can map to several English forms (塔族 ← Thargoid,
 * Thargoids); they are merged rather than picked, because which one the source
 * used is unknowable from the translated text alone, and showing both is
 * honest rather than lossy.
 */
export function buildIndex(terms: GlossaryTerm[]): GlossaryIndex {
  const byZh = new Map<string, { en: Set<string>; category: string }>();

  for (const t of terms) {
    if (!t.zh) continue;
    const forms = [t.term, ...(t.aliases ?? [])].filter(Boolean);
    const existing = byZh.get(t.zh);
    if (existing) {
      for (const f of forms) existing.en.add(f);
    } else {
      byZh.set(t.zh, { en: new Set(forms), category: t.category });
    }
  }

  const entries = [...byZh]
    .map(([zh, v]) => ({ zh, en: [...v.en], category: v.category }))
    .filter((e) => ANNOTATED.has(e.category))
    .sort((a, b) => b.zh.length - a.zh.length);

  // An entry whose Chinese is already Latin (GalNet) gains nothing from an
  // underline and a tooltip repeating itself.
  const opaque = new Set(
    entries.filter((e) => !/[\u3400-\u4dbf\u4e00-\u9fff]/.test(e.zh)).map((e) => e.zh),
  );

  return { entries, opaque };
}

/**
 * Find every glossary term in `text`, longest match winning where they overlap.
 *
 * Returns matches left to right. Callers must escape the source text before
 * using these offsets on markup — the offsets refer to the plain string.
 */
export function findTerms(text: string, index: GlossaryIndex): Match[] {
  if (!text) return [];

  const claimed = new Uint8Array(text.length);
  const out: Match[] = [];

  for (const entry of index.entries) {
    if (index.opaque.has(entry.zh)) continue;

    let from = 0;
    for (;;) {
      const at = text.indexOf(entry.zh, from);
      if (at < 0) break;
      const end = at + entry.zh.length;
      from = at + 1;

      // Skip if any character in this span is already part of a longer term.
      let free = true;
      for (let i = at; i < end; i++) {
        if (claimed[i]) {
          free = false;
          break;
        }
      }
      if (!free) continue;

      for (let i = at; i < end; i++) claimed[i] = 1;
      out.push({ start: at, end, zh: entry.zh, en: entry.en, category: entry.category });
    }
  }

  return out.sort((a, b) => a.start - b.start);
}

/** Distinct terms present in the text, most frequent first — for the footnote. */
export function distinctTerms(
  matches: Match[],
): { zh: string; en: string[]; category: string; count: number }[] {
  const byZh = new Map<string, { zh: string; en: string[]; category: string; count: number }>();
  for (const m of matches) {
    const hit = byZh.get(m.zh);
    if (hit) hit.count++;
    else byZh.set(m.zh, { zh: m.zh, en: m.en, category: m.category, count: 1 });
  }
  return [...byZh.values()].sort((a, b) => b.count - a.count || a.zh.localeCompare(b.zh));
}
