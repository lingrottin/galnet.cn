#!/usr/bin/env node
/**
 * Offline check of the four-table glossary.
 *
 * No CloudBase credentials and no network: the manifest is loaded from disk,
 * the rows are built, and the same queries the site and the translator run are
 * executed against an in-memory SQLite copy. That catches a manifest that
 * violates a table constraint, a reader entry that is not marked, and an
 * abbreviation that lost its candidates.
 */
import { DatabaseSync } from "node:sqlite";
import { annotate } from "../src/lib/annotate.ts";
import { buildIndex, distinctTerms, findTerms } from "../src/lib/glossary.ts";
import { loadGlossaryManifest, validateGlossaryManifest } from "../lib/glossary-manifest.ts";
import { buildGlossaryRows } from "../lib/glossary-populate.ts";
import { LOCAL_SCHEMA, toSqliteDialect } from "../src/lib/sqlite.ts";

let failures = 0;
function check(condition: boolean, message: string): void {
  if (!condition) {
    failures++;
    console.error(`FAIL: ${message}`);
  }
}

const manifest = loadGlossaryManifest();
const { errors } = validateGlossaryManifest(manifest);
check(errors.length === 0, `manifest has errors: ${errors.join("; ")}`);

const rows = buildGlossaryRows(manifest);
check(
  rows.concepts.length === manifest.concepts.counts.concepts,
  `concept count ${rows.concepts.length} != manifest ${manifest.concepts.counts.concepts}`,
);
check(
  rows.translationEntries.length === manifest.concepts.counts.translation_entries,
  `translation count ${rows.translationEntries.length} != manifest ${manifest.concepts.counts.translation_entries}`,
);
check(
  rows.abbreviations.length === manifest.abbreviations.abbreviations.length,
  "abbreviation count does not match the manifest",
);

const db = new DatabaseSync(":memory:");
db.exec(LOCAL_SCHEMA);

const insertConcept = db.prepare(
  `INSERT INTO glossary_concepts (id, category, description_zh, fandom_url)
   VALUES (?, ?, ?, ?)`,
);
for (const c of rows.concepts) {
  insertConcept.run(c.id, c.category, c.description_zh, c.fandom_url);
}
const insertReader = db.prepare(
  `INSERT INTO glossary_reader_entries
     (concept_id, zh_form, en_display, sort_order, mark_in_article)
   VALUES (?, ?, ?, ?, ?)`,
);
for (const r of rows.readerEntries) {
  insertReader.run(r.concept_id, r.zh_form, r.en_display, r.sort_order, r.mark_in_article);
}
const insertTranslation = db.prepare(
  `INSERT INTO glossary_translation_entries
     (concept_id, source_en, target_zh, matching_rule, context_note)
   VALUES (?, ?, ?, ?, ?)`,
);
for (const t of rows.translationEntries) {
  insertTranslation.run(t.concept_id, t.source_en, t.target_zh, t.matching_rule, t.context_note);
}
const insertAbbreviation = db.prepare(
  `INSERT INTO glossary_abbreviations
     (abbreviation, expansion_en, expansion_zh, concept_id, context_note, sort_order)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
for (const a of rows.abbreviations) {
  insertAbbreviation.run(
    a.abbreviation,
    a.expansion_en,
    a.expansion_zh,
    a.concept_id,
    a.context_note,
    a.sort_order,
  );
}

/** The site's reader query, verbatim. */
const readerRows = db
  .prepare(
    toSqliteDialect(`SELECT r.zh_form AS zh,
            r.en_display AS en,
            c.category,
            c.description_zh AS description
     FROM glossary_reader_entries r
     JOIN glossary_concepts c ON c.id = r.concept_id
     WHERE r.mark_in_article = 1
     ORDER BY r.sort_order, r.zh_form`),
  )
  .all() as { zh: string; en: string; category: string; description: string | null }[];

check(readerRows.length > 0, "reader query returned no rows");
check(
  readerRows.every((r) => typeof r.en === "string" && r.en.length > 0),
  "a reader entry has no English display name",
);
check(
  readerRows.every((r) => typeof r.description === "string" && r.description.length > 0),
  "a reader entry has no description",
);

/** The translator's queries, verbatim. */
const translationRows = db
  .prepare(
    toSqliteDialect(`SELECT concept_id, source_en, target_zh, matching_rule, context_note
     FROM glossary_translation_entries
     ORDER BY length(source_en) DESC, source_en`),
  )
  .all() as { source_en: string; target_zh: string }[];
check(translationRows.length === rows.translationEntries.length, "translation query count differs");

const abbrRows = db
  .prepare(
    toSqliteDialect(`SELECT abbreviation, expansion_en, expansion_zh, concept_id, context_note, sort_order
     FROM glossary_abbreviations
     ORDER BY abbreviation, sort_order`),
  )
  .all() as { abbreviation: string; expansion_zh: string }[];
const fss = abbrRows.filter((a) => a.abbreviation === "FSS");
check(fss.length === 2, `FSS should have two candidates, got ${fss.length}`);
check(
  fss.some((a) => a.expansion_zh === "联邦安全局") &&
    fss.some((a) => a.expansion_zh === "全光谱扫描"),
  "FSS candidates are not the two expected meanings",
);

// The translation table carries the full forms; the abbreviation table carries
// both FSS meanings. The ordinary lookup excludes abbreviation forms: the model
// must be asked to choose between them, not handed one silently.
check(
  translationRows.some((r) => r.source_en === "Federal Security Service") &&
    translationRows.some((r) => r.source_en === "Full Spectrum System Scanner"),
  "the FSS full forms are missing from the translation table",
);
const abbrForms = new Set(abbrRows.map((a) => a.abbreviation));
const lookup = new Map(
  translationRows.filter((r) => !abbrForms.has(r.source_en)).map((r) => [r.source_en, r.target_zh]),
);
check(!lookup.has("FSS"), "FSS is in the ordinary translation lookup");

// The reader index: a marked proper noun is found, an unmarked ordinary noun is
// not, and the longest form wins inside a longer phrase.
const index = buildIndex(readerRows);
const text = "联邦安全局与全光谱扫描都在塔族调查中使用了信用点。";
const matches = findTerms(text, index);
const found = new Set(matches.map((m) => m.zh));
check(found.has("联邦安全局"), "联邦安全局 was not marked");
check(found.has("全光谱扫描"), "全光谱扫描 was not marked");
check(!found.has("信用点"), "信用点 should not be marked");
check(
  matches.every((m) => m.en.length > 0),
  "a match has no English display name",
);

const used = distinctTerms(matches);
check(used.length === matches.length, "distinctTerms merged different terms");

// 帝国 is a substring of 帝国参议院 and 帝国海军. Longest-first matching with the
// consumed mask must claim the longer term and leave the shorter one out.
const nested = findTerms("帝国参议院与帝国海军。", index).map((m) => m.zh);
check(
  nested.includes("帝国参议院") && nested.includes("帝国海军") && !nested.includes("帝国"),
  `longest match did not win: ${nested.join(", ")}`,
);

const html = annotate(text, matches);
check(html.includes(`data-en="Federal Security Service"`), "the FSS tooltip is missing");
check(!html.includes("<script"), "annotate emitted a script tag");

db.close();

if (failures > 0) {
  console.error(`\n${failures} glossary check(s) failed`);
  process.exit(1);
}
console.log(
  `glossary ok: ${rows.concepts.length} concepts, ${rows.translationEntries.length} translations, ` +
    `${rows.abbreviations.length} abbreviations, ${readerRows.length} marked`,
);
