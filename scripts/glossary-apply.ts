#!/usr/bin/env node
/**
 * Write the glossary manifest into CloudBase PostgreSQL.
 *
 * This is the cloud counterpart of the seed script's manifest conversion: both
 * call `buildGlossaryRows`, so the two databases receive identical rows.
 *
 * The four tables must exist first — apply
 * `cloudbase/migrations/20261222110000_glossary_four_tables.sql` with
 * `managePgDatabase`. This script only writes data.
 *
 * It is a full refresh, not an upsert-and-prune: the manifest is the source of
 * truth, so rows the manifest no longer declares are deleted. A failed run
 * leaves the tables partially written; re-running is safe because the first
 * statement of every table is a DELETE.
 *
 * Usage:
 *   node --env-file=.env.cloudbase scripts/glossary-apply.ts            # dry run
 *   node --env-file=.env.cloudbase scripts/glossary-apply.ts --apply    # write
 */
import { buildGlossaryRows } from "../lib/glossary-populate.ts";
import { loadGlossaryManifest, validateGlossaryManifest } from "../lib/glossary-manifest.ts";

const apply = process.argv.includes("--apply");
const BATCH = 100;

const envId = process.env.CLOUDBASE_ENV_ID;
const apiKey = process.env.CLOUDBASE_API_KEY;
if (!envId || !apiKey) {
  throw new Error(
    "CLOUDBASE_ENV_ID and CLOUDBASE_API_KEY are required. Run with --env-file=.env.cloudbase.",
  );
}
const base = `https://${envId}.api.tcloudbasegateway.com`;

async function exec(sql: string, parameters: unknown[] = []): Promise<unknown[]> {
  const res = await fetch(`${base}/v1/rdb/exec-pgsql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sql, parameters, role: "cloudbase_postgres" }),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 500)}`);
  return raw ? (JSON.parse(raw) as unknown[]) : [];
}

/** Insert rows in batches, because one statement per call and a statement has a size limit. */
async function insertBatches<T extends object>(
  table: string,
  columns: string[],
  rows: T[],
  conflict: string,
): Promise<void> {
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const params: unknown[] = [];
    const values = batch.map((row) => {
      const base = params.length;
      const placeholders = columns.map((column, j) => {
        params.push((row as Record<string, unknown>)[column]);
        return `$${base + j + 1}`;
      });
      return `(${placeholders.join(", ")})`;
    });
    await exec(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${values.join(", ")}
       ON CONFLICT ${conflict}`,
      params,
    );
  }
}

async function main(): Promise<void> {
  const manifest = loadGlossaryManifest();
  const { errors, warnings } = validateGlossaryManifest(manifest);
  for (const w of warnings) console.warn(`warning: ${w}`);
  if (errors.length) {
    throw new Error(`glossary manifest is invalid:\n${errors.map((e) => `  ${e}`).join("\n")}`);
  }

  const rows = buildGlossaryRows(manifest);
  console.log(
    `manifest: ${rows.concepts.length} concepts, ${rows.readerEntries.length} reader entries, ` +
      `${rows.translationEntries.length} translation entries, ${rows.abbreviations.length} abbreviations`,
  );

  if (!apply) {
    console.log("dry run only; pass --apply to write");
    return;
  }

  // Child tables first: the foreign keys point at the concepts.
  await exec(`DELETE FROM glossary_reader_entries`);
  await exec(`DELETE FROM glossary_translation_entries`);
  await exec(`DELETE FROM glossary_abbreviations`);
  await exec(`DELETE FROM glossary_concepts`);

  await insertBatches(
    "glossary_concepts",
    ["id", "category", "description_zh", "fandom_url"],
    rows.concepts,
    `(id) DO UPDATE SET category = EXCLUDED.category,
       description_zh = EXCLUDED.description_zh, fandom_url = EXCLUDED.fandom_url`,
  );
  await insertBatches(
    "glossary_reader_entries",
    ["concept_id", "zh_form", "en_display", "sort_order", "mark_in_article"],
    rows.readerEntries,
    `(concept_id, zh_form) DO UPDATE SET en_display = EXCLUDED.en_display,
       sort_order = EXCLUDED.sort_order, mark_in_article = EXCLUDED.mark_in_article`,
  );
  await insertBatches(
    "glossary_translation_entries",
    ["concept_id", "source_en", "target_zh", "matching_rule", "context_note"],
    rows.translationEntries,
    `(concept_id, source_en) DO UPDATE SET target_zh = EXCLUDED.target_zh,
       matching_rule = EXCLUDED.matching_rule, context_note = EXCLUDED.context_note`,
  );
  await insertBatches(
    "glossary_abbreviations",
    ["abbreviation", "expansion_en", "expansion_zh", "concept_id", "context_note", "sort_order"],
    rows.abbreviations,
    `(abbreviation, expansion_en) DO UPDATE SET expansion_zh = EXCLUDED.expansion_zh,
       concept_id = EXCLUDED.concept_id, context_note = EXCLUDED.context_note,
       sort_order = EXCLUDED.sort_order`,
  );

  console.log("glossary applied");
}

await main();
