/**
 * The glossary manifest: the version-controlled source of truth for the four
 * glossary tables.
 *
 * `glossary/concepts.json` is generated from the legacy `glossary` table by
 * `scripts/glossary-build.ts` and then edited by hand — that is where a term's
 * Chinese description lives, and where the FSS split and the merged
 * full-name/abbreviation rows are declared. The database is a copy of it, not
 * the other way round.
 *
 * This module only loads and checks the files. It is imported by scripts, never
 * by a page: the site reads the tables, so a running server must not depend on
 * the manifest being present in the deployed bundle.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type MatchingRule = "exact" | "word" | "phrase";

export interface TranslationEntry {
  source_en: string;
  target_zh: string;
  matching_rule: MatchingRule;
  context_note: string | null;
}

export interface ConceptSplit {
  /** The legacy row this concept replaces, when one row covered two concepts. */
  zh: string;
  /** The English forms that belong to this concept, when the row was ambiguous. */
  forms?: string[];
}

export interface Concept {
  id: string;
  zh: string;
  en: string[];
  category: string;
  description: string | null;
  fandom_url: string | null;
  mark_in_article: boolean;
  /** Legacy `glossary.zh` rows this concept absorbs. */
  legacy: string[];
  split: ConceptSplit[];
  translation_entries: TranslationEntry[];
}

export interface ConceptsManifest {
  version: number;
  generated_at: string;
  counts: {
    concepts: number;
    reader_entries: number;
    translation_entries: number;
    abbreviations: number;
    with_description: number;
  };
  concepts: Concept[];
}

export interface Abbreviation {
  abbreviation: string;
  expansion_en: string;
  expansion_zh: string;
  concept_id: string | null;
  context_note: string | null;
  sort_order: number;
}

export interface AbbreviationsManifest {
  version: number;
  generated_at: string;
  abbreviations: Abbreviation[];
}

export interface GlossaryManifest {
  concepts: ConceptsManifest;
  abbreviations: AbbreviationsManifest;
}

export interface ValidationResult {
  errors: string[];
  warnings: string[];
}

// This file lives in `lib/`, one level below the project root.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const MANIFEST_PATHS = {
  concepts: path.join(ROOT, "glossary/concepts.json"),
  abbreviations: path.join(ROOT, "glossary/abbreviations.json"),
};

const MATCHING_RULES = new Set<MatchingRule>(["exact", "word", "phrase"]);
const FANDOM_PREFIX = "https://elite-dangerous.fandom.com/wiki/";

export function loadGlossaryManifest(): GlossaryManifest {
  return {
    concepts: JSON.parse(readFileSync(MANIFEST_PATHS.concepts, "utf8")) as ConceptsManifest,
    abbreviations: JSON.parse(
      readFileSync(MANIFEST_PATHS.abbreviations, "utf8"),
    ) as AbbreviationsManifest,
  };
}

/**
 * Check the manifest before it reaches a database.
 *
 * Errors are things that would break a table constraint or silently make a
 * term unreachable; warnings are things a reviewer should look at but that are
 * legitimate (a term with no Fandom page, a concept nobody marks in articles).
 */
export function validateGlossaryManifest(manifest: GlossaryManifest): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { concepts } = manifest.concepts;
  const { abbreviations } = manifest.abbreviations;

  const byId = new Map<string, Concept>();
  const byZh = new Map<string, string>();
  const sourceOwners = new Map<string, string[]>();

  for (const c of concepts) {
    if (!c.id) errors.push("a concept has an empty id");
    if (byId.has(c.id)) errors.push(`duplicate concept id: ${c.id}`);
    byId.set(c.id, c);

    if (!c.zh) errors.push(`${c.id}: empty zh`);
    if (byZh.has(c.zh)) errors.push(`${c.id}: zh "${c.zh}" is also used by ${byZh.get(c.zh)}`);
    byZh.set(c.zh, c.id);

    if (!c.en.length) errors.push(`${c.id}: no English forms`);
    if (!c.category) errors.push(`${c.id}: empty category`);
    if (!c.description) warnings.push(`${c.id}: no description`);
    if (c.fandom_url && !c.fandom_url.startsWith(FANDOM_PREFIX)) {
      errors.push(`${c.id}: fandom_url is not a Fandom wiki URL: ${c.fandom_url}`);
    } else if (c.fandom_url && /\s/.test(c.fandom_url)) {
      errors.push(`${c.id}: fandom_url contains whitespace: ${c.fandom_url}`);
    } else if (!c.fandom_url) {
      warnings.push(`${c.id}: no fandom_url`);
    }

    if (!c.translation_entries.length) errors.push(`${c.id}: no translation entries`);

    const own = new Set<string>();
    for (const t of c.translation_entries) {
      if (!t.source_en) errors.push(`${c.id}: translation entry with empty source_en`);
      if (!t.target_zh) errors.push(`${c.id}: ${t.source_en} has an empty target_zh`);
      if (!MATCHING_RULES.has(t.matching_rule)) {
        errors.push(`${c.id}: ${t.source_en} has unknown matching_rule "${t.matching_rule}"`);
      }
      if (own.has(t.source_en)) {
        errors.push(`${c.id}: duplicate translation entry for ${t.source_en}`);
      }
      own.add(t.source_en);
      const owners = sourceOwners.get(t.source_en) ?? [];
      owners.push(c.id);
      sourceOwners.set(t.source_en, owners);
    }

    // A concept's own reader entry must be one of its English display forms
    // only in the sense that the display form exists; the Chinese is free.
    if (c.en.length > 1 && c.en[0] !== c.en[0]!.trim()) {
      errors.push(`${c.id}: English display form has surrounding whitespace`);
    }
  }

  // The same English form may render as two Chinese terms only when the form is
  // an abbreviation the translator is asked to disambiguate (FSS). Otherwise it
  // is a translation rule that contradicts itself.
  const abbreviationForms = new Set(abbreviations.map((a) => a.abbreviation));
  for (const [source, owners] of sourceOwners) {
    if (owners.length < 2) continue;
    if (!abbreviationForms.has(source)) {
      errors.push(`source_en "${source}" maps to several concepts but is not an abbreviation`);
    }
  }

  const abbrKeys = new Set<string>();
  for (const a of abbreviations) {
    const key = `${a.abbreviation}|${a.expansion_en}`;
    if (abbrKeys.has(key))
      errors.push(`duplicate abbreviation row: ${a.abbreviation} = ${a.expansion_en}`);
    abbrKeys.add(key);

    if (!a.abbreviation) errors.push("an abbreviation row has an empty abbreviation");
    if (!a.expansion_en) errors.push(`${a.abbreviation}: empty expansion_en`);
    if (!a.expansion_zh) errors.push(`${a.abbreviation}: empty expansion_zh`);
    if (a.abbreviation !== a.abbreviation.toUpperCase()) {
      warnings.push(`${a.abbreviation}: abbreviation is not uppercase`);
    }
    if (a.concept_id && !byId.has(a.concept_id)) {
      errors.push(`${a.abbreviation}: unknown concept_id "${a.concept_id}"`);
    }
  }

  // An abbreviation with no concept cannot be stored per article, which is the
  // whole point of collecting the translator's choice.
  for (const a of abbreviations) {
    if (!a.concept_id) warnings.push(`${a.abbreviation}: no concept_id, cannot be recorded`);
  }

  const marked = concepts.filter((c) => c.mark_in_article).length;
  if (marked === 0) warnings.push("no concept is marked for in-article annotation");

  return { errors, warnings };
}

/** Concept ids that are abbreviations, for excluding them from ordinary lookup. */
export function abbreviationForms(manifest: GlossaryManifest): Set<string> {
  return new Set(manifest.abbreviations.abbreviations.map((a) => a.abbreviation));
}
