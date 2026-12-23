/**
 * Turn the glossary manifest into the four table row sets.
 *
 * Shared by `scripts/seed-local.ts` (local SQLite) and `scripts/glossary-apply.ts`
 * (cloud PostgreSQL), so the two databases cannot drift apart: the same manifest
 * produces the same rows on both.
 */
import type { GlossaryManifest } from "./glossary-manifest.ts";

export interface ConceptRow {
  id: string;
  category: string;
  description_zh: string | null;
  fandom_url: string | null;
}

export interface ReaderEntryRow {
  concept_id: string;
  zh_form: string;
  en_display: string;
  sort_order: number;
  mark_in_article: number;
}

export interface TranslationRow {
  concept_id: string;
  source_en: string;
  target_zh: string;
  matching_rule: string;
  context_note: string | null;
}

export interface AbbreviationRow {
  abbreviation: string;
  expansion_en: string;
  expansion_zh: string;
  concept_id: string | null;
  context_note: string | null;
  sort_order: number;
}

export interface GlossaryRows {
  concepts: ConceptRow[];
  readerEntries: ReaderEntryRow[];
  translationEntries: TranslationRow[];
  abbreviations: AbbreviationRow[];
}

export function buildGlossaryRows(manifest: GlossaryManifest): GlossaryRows {
  const notes = new Map(
    manifest.abbreviations.abbreviations.map((a) => [a.abbreviation, a.context_note]),
  );

  const concepts: ConceptRow[] = [];
  const readerEntries: ReaderEntryRow[] = [];
  const translationEntries: TranslationRow[] = [];

  manifest.concepts.concepts.forEach((c, index) => {
    concepts.push({
      id: c.id,
      category: c.category,
      description_zh: c.description,
      fandom_url: c.fandom_url,
    });

    // One reader entry per concept. `en_display` is what the footnote shows, so
    // it is the canonical English name, not every form the source used.
    readerEntries.push({
      concept_id: c.id,
      zh_form: c.zh,
      en_display: c.en[0] ?? c.zh,
      sort_order: index,
      mark_in_article: c.mark_in_article ? 1 : 0,
    });

    for (const t of c.translation_entries) {
      translationEntries.push({
        concept_id: c.id,
        source_en: t.source_en,
        target_zh: t.target_zh,
        matching_rule: t.matching_rule,
        // An abbreviation's disambiguation note belongs to the entry, so a human
        // reading the table sees why FSS has two rows.
        context_note: t.context_note ?? notes.get(t.source_en) ?? null,
      });
    }
  });

  const abbreviations: AbbreviationRow[] = manifest.abbreviations.abbreviations.map((a) => ({
    abbreviation: a.abbreviation,
    expansion_en: a.expansion_en,
    expansion_zh: a.expansion_zh,
    concept_id: a.concept_id,
    context_note: a.context_note,
    sort_order: a.sort_order,
  }));

  return { concepts, readerEntries, translationEntries, abbreviations };
}
