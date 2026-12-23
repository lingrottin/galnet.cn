#!/usr/bin/env node
/**
 * Write the glossary manifest into the local SQLite file.
 *
 * `pnpm seed` rebuilds the whole local file from the cloud, which is the right
 * way to refresh the articles but overkill for a glossary edit. This script
 * only replaces the four glossary tables, leaving the articles and the legacy
 * `glossary` copy untouched, so the dev site picks up a new manifest without a
 * cloud read.
 *
 * Usage:
 *   node scripts/glossary-apply-local.ts
 *   node scripts/glossary-apply-local.ts --out data/galnet.sqlite
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildGlossaryRows } from "../lib/glossary-populate.ts";
import { loadGlossaryManifest, validateGlossaryManifest } from "../lib/glossary-manifest.ts";

const argOf = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

const outPath = path.resolve(argOf("--out", "data/galnet.sqlite"));
if (!existsSync(outPath)) {
  throw new Error(`${outPath} does not exist. Run pnpm seed first.`);
}

const manifest = loadGlossaryManifest();
const { errors } = validateGlossaryManifest(manifest);
if (errors.length) {
  throw new Error(`glossary manifest is invalid:\n${errors.map((e) => `  ${e}`).join("\n")}`);
}
const glossary = buildGlossaryRows(manifest);

const db = new DatabaseSync(outPath);
db.exec("BEGIN");
try {
  // Children first, then the concepts. The manifest is the source of truth, so
  // a row it no longer declares must not survive.
  for (const table of [
    "glossary_abbreviations",
    "glossary_translation_entries",
    "glossary_reader_entries",
    "glossary_concepts",
  ]) {
    db.exec(`DELETE FROM ${table}`);
  }

  const insertConcept = db.prepare(
    `INSERT INTO glossary_concepts (id, category, description_zh, fandom_url)
     VALUES (:id, :category, :description_zh, :fandom_url)`,
  );
  for (const c of glossary.concepts) {
    insertConcept.run({
      id: c.id,
      category: c.category,
      description_zh: c.description_zh,
      fandom_url: c.fandom_url,
    });
  }

  const insertReader = db.prepare(
    `INSERT INTO glossary_reader_entries
       (concept_id, zh_form, en_display, sort_order, mark_in_article)
     VALUES (:concept_id, :zh_form, :en_display, :sort_order, :mark_in_article)`,
  );
  for (const r of glossary.readerEntries) {
    insertReader.run({
      concept_id: r.concept_id,
      zh_form: r.zh_form,
      en_display: r.en_display,
      sort_order: r.sort_order,
      mark_in_article: r.mark_in_article,
    });
  }

  const insertTranslation = db.prepare(
    `INSERT INTO glossary_translation_entries
       (concept_id, source_en, target_zh, matching_rule, context_note)
     VALUES (:concept_id, :source_en, :target_zh, :matching_rule, :context_note)`,
  );
  for (const t of glossary.translationEntries) {
    insertTranslation.run({
      concept_id: t.concept_id,
      source_en: t.source_en,
      target_zh: t.target_zh,
      matching_rule: t.matching_rule,
      context_note: t.context_note,
    });
  }

  const insertAbbreviation = db.prepare(
    `INSERT INTO glossary_abbreviations
       (abbreviation, expansion_en, expansion_zh, concept_id, context_note, sort_order)
     VALUES (:abbreviation, :expansion_en, :expansion_zh, :concept_id, :context_note, :sort_order)`,
  );
  for (const a of glossary.abbreviations) {
    insertAbbreviation.run({
      abbreviation: a.abbreviation,
      expansion_en: a.expansion_en,
      expansion_zh: a.expansion_zh,
      concept_id: a.concept_id,
      context_note: a.context_note,
      sort_order: a.sort_order,
    });
  }

  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}

const counts = Object.fromEntries(
  [
    "glossary_concepts",
    "glossary_reader_entries",
    "glossary_translation_entries",
    "glossary_abbreviations",
  ].map((table) => [
    table,
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
  ]),
);
db.close();

console.log(`wrote ${outPath}`);
for (const [table, n] of Object.entries(counts)) console.log(`  ${table}: ${n}`);
