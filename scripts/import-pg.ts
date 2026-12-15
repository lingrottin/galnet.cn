#!/usr/bin/env node
/**
 * Export the latest D1 snapshot as a JSON Lines file for PostgreSQL.
 *
 * The local SQLite file is the exact snapshot that was serving the site, so
 * the export reads it directly rather than re-parsing the crawl output. Rows
 * are written one JSON object per line:
 *
 *   {"kind":"article","row":[...]}
 *   {"kind":"glossary","row":[...]}
 *
 * This format avoids hand-built SQL escaping (article bodies are long Chinese
 * text containing quotes and backslashes) and lets the apply script use
 * parameterized INSERTs, which are one statement per request on exec-pgsql.
 *
 *   node --env-file=.env.cloudbase scripts/import-pg.ts \
 *     --db .cloudflare/state/v3/d1/miniflare-D1DatabaseObject/<db>.sqlite \
 *     --out cloudbase-import/pg-import.jsonl
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const argOf = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

function findDb(): string {
  const dir = ".cloudflare/state/v3/d1/miniflare-D1DatabaseObject";
  const files = readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f.startsWith("d3"));
  if (files.length !== 1)
    throw new Error(`expected one D1 database under ${dir}, found ${files.length}`);
  return path.join(dir, files[0]!);
}

const dbPath = path.resolve(argOf("--db", findDb()));
const outPath = path.resolve(argOf("--out", "cloudbase-import/pg-import.jsonl"));
mkdirSync(path.dirname(outPath), { recursive: true });

const db = new DatabaseSync(dbPath);
const articles = db
  .prepare(
    `SELECT id, url, published, title_en, title_zh, content_zh, content_en,
            content_en_chars, image_key, status, model, translated_at, created_at, updated_at
     FROM articles ORDER BY id`,
  )
  .all() as Record<string, unknown>[];
const glossary = db
  .prepare(`SELECT zh, en, category, annotate FROM glossary ORDER BY zh`)
  .all() as Record<string, unknown>[];

const lines: string[] = [];
for (const a of articles) {
  lines.push(
    JSON.stringify({
      kind: "article",
      row: [
        a.id,
        a.url,
        a.published,
        a.title_en,
        a.title_zh,
        a.content_zh,
        a.content_en,
        a.content_en_chars,
        a.image_key,
        a.status,
        a.model,
        a.translated_at,
        a.created_at,
        a.updated_at,
      ],
    }),
  );
}
for (const g of glossary) {
  lines.push(JSON.stringify({ kind: "glossary", row: [g.zh, g.en, g.category, g.annotate] }));
}

writeFileSync(outPath, lines.join("\n") + "\n", "utf8");
console.log(`source:  ${dbPath}`);
console.log(`articles: ${articles.length}`);
console.log(`glossary: ${glossary.length}`);
console.log(`wrote:   ${outPath} (${(lines.join("\n").length / 1024 / 1024).toFixed(1)} MB)`);
