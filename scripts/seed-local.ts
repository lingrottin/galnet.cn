#!/usr/bin/env node
/**
 * Copy the archive from CloudBase PostgreSQL into the local SQLite file.
 *
 * The local file is what development reads, so it has to be a copy of the
 * cloud database rather than a separate export format. The cloud database is
 * the source of truth: it is edited in place — a translation is corrected, a
 * title is fixed — and this script pulls those edits down.
 *
 * The copy is a full refresh rather than an incremental sync. The archive is
 * 3,490 rows; a full refresh takes a few seconds over the gateway and removes
 * a whole class of bug where the local file drifts from the cloud one in a way
 * nobody notices until a page renders the wrong text.
 *
 * The glossary is the one part that is not a straight copy. The cloud still
 * holds the legacy single-row table until the four-table migration is applied,
 * so the seed copies those rows into the legacy local table and then fills the
 * four new tables from `glossary/concepts.json` — the same manifest the cloud
 * apply script will use. Until the migration lands, the local and cloud
 * glossaries are therefore read from different shapes on purpose.
 *
 * The FTS tables are rebuilt from the copied rows, because their contents are
 * derived from the articles and the old encoding is not stored anywhere.
 *
 * Usage:
 *   node --env-file=.env.cloudbase scripts/seed-local.ts
 *   node --env-file=.env.cloudbase scripts/seed-local.ts --out data/galnet.sqlite
 */
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { buildGlossaryRows } from "../lib/glossary-populate.ts";
import { loadGlossaryManifest, validateGlossaryManifest } from "../lib/glossary-manifest.ts";
import { encodeBigram } from "../src/lib/search.ts";
import { LOCAL_SCHEMA } from "../src/lib/sqlite.ts";

const argOf = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

const envId = process.env.CLOUDBASE_ENV_ID;
const apiKey = process.env.CLOUDBASE_API_KEY;
if (!envId || !apiKey) {
  throw new Error(
    "CLOUDBASE_ENV_ID and CLOUDBASE_API_KEY are required. Run with --env-file=.env.cloudbase.",
  );
}
const base = `https://${envId}.api.tcloudbasegateway.com`;

const outPath = path.resolve(argOf("--out", "data/galnet.sqlite"));

/** Columns, in the order both the cloud table and the local table use. */
const ARTICLE_COLUMNS = [
  "id",
  "url",
  "published",
  "title_en",
  "title_zh",
  "content_zh",
  "content_en",
  "content_en_chars",
  "image_key",
  "status",
  "model",
  "translated_at",
  "created_at",
  "updated_at",
];

/**
 * The article query, in pages.
 *
 * The bodies are large — the whole archive is around 21 MB of text — so the
 * pages are fetched one at a time and written as they arrive rather than
 * being held in memory all at once.
 */
function articleQuery(last: { published: string; id: string } | null): string {
  const columns = ARTICLE_COLUMNS.join(", ");
  return last
    ? `SELECT ${columns} FROM articles
       WHERE (published, id) < ($1, $2)
       ORDER BY published DESC, id DESC LIMIT 1000`
    : `SELECT ${columns} FROM articles
       ORDER BY published DESC, id DESC LIMIT 1000`;
}

/** The cloud glossary has no `description` column yet; descriptions live in the manifest. */
const GLOSSARY_SQL = `SELECT zh, en, category, annotate FROM glossary ORDER BY zh`;

interface ArticleRow {
  id: string;
  url: string;
  published: string;
  title_en: string;
  title_zh: string | null;
  content_zh: string | null;
  content_en: string | null;
  content_en_chars: number | null;
  image_key: string | null;
  status: string;
  model: string | null;
  translated_at: string | null;
  created_at: string;
  updated_at: string;
}

interface GlossaryRow {
  zh: string;
  en: string;
  category: string;
  annotate: number;
}

/**
 * Run a statement against the cloud database.
 *
 * The gateway takes one statement per request and returns a JSON array of
 * rows. `role` asks for the application management role, because a bare API
 * Key runs as the read-only gateway role.
 */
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

async function main(): Promise<void> {
  const started = Date.now();

  const manifest = loadGlossaryManifest();
  const { errors } = validateGlossaryManifest(manifest);
  if (errors.length) {
    throw new Error(`glossary manifest is invalid:\n${errors.map((e) => `  ${e}`).join("\n")}`);
  }
  const glossary = buildGlossaryRows(manifest);

  console.log(`reading from ${envId} …`);

  // The local file is written with node:sqlite, which is built into Node 26.
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(path.dirname(outPath), { recursive: true });

  // Remove a stale file so a schema change cannot leave an old table behind.
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${outPath}${suffix}`, { force: true });
  }

  const db = new DatabaseSync(outPath);
  db.exec(LOCAL_SCHEMA);

  const insertArticle = db.prepare(
    `INSERT INTO articles (${ARTICLE_COLUMNS.join(", ")})
     VALUES (${ARTICLE_COLUMNS.map((c) => `:${c}`).join(", ")})`,
  );
  const insertZh = db.prepare(
    `INSERT INTO articles_fts (id, title_seg, body_seg) VALUES (:id, :title_seg, :body_seg)`,
  );
  const insertEn = db.prepare(
    `INSERT INTO en_fts (id, title_en, body_en) VALUES (:id, :title_en, :body_en)`,
  );

  let count = 0;
  let glossaryCount = 0;
  db.exec("BEGIN");
  try {
    // The articles are paged out of the cloud database and written as each
    // page arrives. The archive is around 21 MB of text, and holding it all
    // in memory first would double that for no benefit.
    let last: { published: string; id: string } | null = null;
    for (;;) {
      const page = (await exec(
        articleQuery(last),
        last ? [last.published, last.id] : [],
      )) as ArticleRow[];

      for (const a of page) {
        insertArticle.run({
          id: a.id,
          url: a.url,
          published: a.published,
          title_en: a.title_en,
          title_zh: a.title_zh,
          content_zh: a.content_zh,
          content_en: a.content_en,
          content_en_chars: Number(a.content_en_chars ?? 0),
          image_key: a.image_key,
          status: a.status,
          model: a.model,
          translated_at: a.translated_at,
          created_at: a.created_at,
          updated_at: a.updated_at,
        });
        insertZh.run({
          id: a.id,
          title_seg: encodeBigram(a.title_zh ?? ""),
          body_seg: encodeBigram(a.content_zh ?? ""),
        });
        insertEn.run({
          id: a.id,
          title_en: a.title_en,
          body_en: a.content_en ?? "",
        });
      }

      count += page.length;
      process.stdout.write(`\rarticles: ${count}`);
      if (page.length < 1000) break;
      const tail = page[page.length - 1]!;
      last = { published: tail.published, id: tail.id };
    }

    // The legacy table is kept so `pnpm glossary:build` can regenerate the
    // manifest from a fresh copy of the cloud rows. The application never
    // reads it.
    const legacy = (await exec(GLOSSARY_SQL)) as GlossaryRow[];
    const insertLegacy = db.prepare(
      `INSERT INTO glossary (zh, en, category, annotate)
       VALUES (:zh, :en, :category, :annotate)`,
    );
    for (const g of legacy) {
      insertLegacy.run({
        zh: g.zh,
        en: g.en,
        category: g.category,
        annotate: Number(g.annotate),
      });
    }
    glossaryCount = legacy.length;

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
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  db.exec("ANALYZE");
  db.close();

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  process.stdout.write("\r");
  console.log(
    `wrote ${outPath}: ${count} article(s), ${glossaryCount} legacy glossary row(s), ` +
      `${glossary.concepts.length} concept(s) in ${seconds}s`,
  );
}

await main();
