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
 * The FTS tables are rebuilt from the copied rows, because their contents are
 * derived from the articles and the old encoding is not stored anywhere.
 *
 * Usage:
 *   node --env-file=.env.cloudbase scripts/seed-local.ts
 *   node --env-file=.env.cloudbase scripts/seed-local.ts --out data/galnet.sqlite
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { encodeBigram } from "../src/lib/search.ts";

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

  console.log(`reading from ${envId} …`);

  // The local file is written with node:sqlite, which is built into Node 26.
  const { DatabaseSync } = await import("node:sqlite");
  mkdirSync(path.dirname(outPath), { recursive: true });

  // Remove a stale file so a schema change cannot leave an old table behind.
  const { rmSync } = await import("node:fs");
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${outPath}${suffix}`, { force: true });
  }

  const db = new DatabaseSync(outPath);
  db.exec(`
    CREATE TABLE articles (
      id                TEXT PRIMARY KEY,
      url               TEXT NOT NULL UNIQUE,
      published         TEXT NOT NULL,
      title_en          TEXT NOT NULL,
      title_zh          TEXT,
      content_zh        TEXT,
      content_en        TEXT,
      content_en_chars  INTEGER NOT NULL DEFAULT 0,
      image_key         TEXT,
      status            TEXT NOT NULL DEFAULT 'pending',
      attempts          INTEGER NOT NULL DEFAULT 0,
      last_error        TEXT,
      model             TEXT,
      translated_at     TEXT,
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL
    );
    CREATE INDEX idx_articles_published ON articles(status, published DESC);
    CREATE INDEX idx_articles_pending   ON articles(status, published)
      WHERE status IN ('pending','draft');
    CREATE TABLE glossary (
      zh        TEXT PRIMARY KEY,
      en        TEXT NOT NULL,
      category  TEXT NOT NULL,
      annotate  INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX idx_glossary_annotate ON glossary(annotate) WHERE annotate = 1;
    CREATE VIRTUAL TABLE articles_fts USING fts5(
      id UNINDEXED, title_seg, body_seg, tokenize='unicode61'
    );
    CREATE VIRTUAL TABLE en_fts USING fts5(
      id UNINDEXED, title_en, body_en, tokenize='unicode61'
    );
  `);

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

    const glossary = (await exec(GLOSSARY_SQL)) as GlossaryRow[];
    const insertGlossary = db.prepare(
      `INSERT INTO glossary (zh, en, category, annotate) VALUES (:zh, :en, :category, :annotate)`,
    );
    for (const g of glossary) {
      insertGlossary.run({
        zh: g.zh,
        en: g.en,
        category: g.category,
        annotate: Number(g.annotate),
      });
    }
    glossaryCount = glossary.length;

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
    `wrote ${outPath}: ${count} article(s), ${glossaryCount} glossary entr(ies) in ${seconds}s`,
  );
}

await main();
