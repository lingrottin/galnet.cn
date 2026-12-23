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
  zh: string;
  /** The English display name shown in the footnote. */
  en: string;
  category: string;
  /** A short introduction, or null when the term has not been described yet. */
  description?: string | null;
  /** The concept's Fandom page, or null when it has none. */
  fandomUrl?: string | null;
}

export interface Match {
  /** Character offset into the scanned text. */
  start: number;
  end: number;
  zh: string;
  /** The English display name; one string, because one Chinese form is one concept. */
  en: string;
  category: string;
  description: string | null;
  /** The concept's Fandom page, or null when it has none. */
  fandomUrl: string | null;
  /**
   * What the tooltip shows, when it is not the English display name. An
   * abbreviation is marked with its Chinese expansion, because the reader sees
   * the abbreviation and needs the meaning, not the English full name.
   */
  tooltip?: string;
}

export interface GlossaryIndex {
  /** Longest first, so the mask always claims the widest term. */
  entries: {
    zh: string;
    en: string;
    category: string;
    description: string | null;
    fandomUrl: string | null;
  }[];
  /** Latin-identical entries: no underline, since the reader can already read them. */
  opaque: Set<string>;
}

/**
 * Build the reverse index.
 *
 * Which terms are marked at all is decided by `mark_in_article` on the reader
 * entry, not by a category whitelist here: the manifest says which proper nouns
 * need explaining, and ordinary nouns like 星港 or 信用点 are left alone. One
 * Chinese form is one concept, so there is nothing to merge.
 */
export function buildIndex(terms: GlossaryTerm[]): GlossaryIndex {
  const byZh = new Map<
    string,
    { en: string; category: string; description: string | null; fandomUrl: string | null }
  >();

  for (const t of terms) {
    if (!t.zh || byZh.has(t.zh)) continue;
    byZh.set(t.zh, {
      en: t.en,
      category: t.category,
      description: t.description ?? null,
      fandomUrl: t.fandomUrl ?? null,
    });
  }

  const entries = [...byZh]
    .map(([zh, v]) => ({ zh, ...v }))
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
      out.push({
        start: at,
        end,
        zh: entry.zh,
        en: entry.en,
        category: entry.category,
        description: entry.description,
        fandomUrl: entry.fandomUrl,
      });
    }
  }

  return out.sort((a, b) => a.start - b.start);
}

/** Distinct terms present in the text, most frequent first — for the footnote. */
export function distinctTerms(matches: Match[]): {
  zh: string;
  en: string;
  category: string;
  count: number;
  description: string | null;
  fandomUrl: string | null;
}[] {
  const byZh = new Map<
    string,
    {
      zh: string;
      en: string;
      category: string;
      count: number;
      description: string | null;
      fandomUrl: string | null;
    }
  >();
  for (const m of matches) {
    const hit = byZh.get(m.zh);
    if (hit) {
      hit.count++;
      if (!hit.description && m.description) hit.description = m.description;
      if (!hit.fandomUrl && m.fandomUrl) hit.fandomUrl = m.fandomUrl;
    } else {
      byZh.set(m.zh, {
        zh: m.zh,
        en: m.en,
        category: m.category,
        count: 1,
        description: m.description,
        fandomUrl: m.fandomUrl,
      });
    }
  }
  return [...byZh.values()].sort((a, b) => b.count - a.count || a.zh.localeCompare(b.zh));
}
