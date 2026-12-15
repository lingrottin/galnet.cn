#!/usr/bin/env node
/**
 * Load the JSONL export into CloudBase PostgreSQL.
 *
 * exec-pgsql accepts one SQL statement per HTTP request (multiple semicolon-
 * separated statements fail with "cannot insert multiple commands into a
 * prepared statement"), so rows are sent as batched parameterized INSERTs.
 * Every statement is an idempotent upsert: a failed run can be repeated.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const argOf = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

const envId = process.env.CLOUDBASE_ENV_ID;
const apiKey = process.env.CLOUDBASE_API_KEY;
if (!envId || !apiKey) throw new Error("CLOUDBASE_ENV_ID and CLOUDBASE_API_KEY are required");
const base = `https://${envId}.api.tcloudbasegateway.com/v1/rdb/exec-pgsql`;
const input = path.resolve(argOf("--in", "cloudbase-import/pg-import.jsonl"));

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
const ARTICLE_SQL = `INSERT INTO public.articles (${ARTICLE_COLUMNS.join(", ")}) VALUES %ROWS%
ON CONFLICT (id) DO UPDATE SET
  url = excluded.url, published = excluded.published, title_en = excluded.title_en,
  title_zh = excluded.title_zh, content_zh = excluded.content_zh, content_en = excluded.content_en,
  content_en_chars = excluded.content_en_chars, image_key = excluded.image_key,
  status = excluded.status, model = excluded.model, translated_at = excluded.translated_at,
  created_at = excluded.created_at, updated_at = excluded.updated_at RETURNING id`;

const GLOSSARY_SQL = `INSERT INTO public.glossary (zh, en, category, annotate) VALUES %ROWS%
ON CONFLICT (zh) DO UPDATE SET
  en = excluded.en, category = excluded.category, annotate = excluded.annotate RETURNING zh`;

interface Line {
  kind: "article" | "glossary";
  row: unknown[];
}

async function exec(sql: string, parameters: unknown[]): Promise<unknown> {
  const res = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sql, parameters, role: "cloudbase_postgres" }),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 500)}`);
  return raw ? JSON.parse(raw) : [];
}

async function main(): Promise<void> {
  const lines = readFileSync(input, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Line);
  const articles = lines.filter((l) => l.kind === "article").map((l) => l.row);
  const glossary = lines.filter((l) => l.kind === "glossary").map((l) => l.row);
  console.log(`input: ${input}\narticles: ${articles.length}, glossary: ${glossary.length}`);

  let done = 0;
  const started = Date.now();
  for (let i = 0; i < articles.length;) {
    // Keep each request comfortably below a couple of megabytes.
    const batch: unknown[][] = [];
    let bytes = 0;
    while (i < articles.length && batch.length < 50 && (batch.length === 0 || bytes < 1_200_000)) {
      const row = articles[i]!;
      batch.push(row);
      bytes += Buffer.byteLength(JSON.stringify(row));
      i++;
    }
    const placeholders: string[] = [];
    const params: unknown[] = [];
    for (const row of batch) {
      const ids = row.map((_, c) => `$${params.length + c + 1}`);
      placeholders.push(`(${ids.join(", ")})`);
      params.push(...row);
    }
    const sql = ARTICLE_SQL.replace("%ROWS%", placeholders.join(", "));
    const returned = (await exec(sql, params)) as unknown[];
    done += returned.length;
    if (done % 250 < batch.length || done === articles.length) {
      const sec = ((Date.now() - started) / 1000).toFixed(1);
      console.log(
        `articles ${done}/${articles.length} (${sec}s, batch ${batch.length}, ${(bytes / 1024).toFixed(0)} KB)`,
      );
    }
  }

  for (let i = 0; i < glossary.length; i += 100) {
    const batch = glossary.slice(i, i + 100);
    const placeholders: string[] = [];
    const params: unknown[] = [];
    for (const row of batch) {
      const ids = row.map((_, c) => `$${params.length + c + 1}`);
      placeholders.push(`(${ids.join(", ")})`);
      params.push(...row);
    }
    await exec(GLOSSARY_SQL.replace("%ROWS%", placeholders.join(", ")), params);
  }
  console.log(`glossary ${glossary.length}/${glossary.length}`);

  // Planner statistics right after the bulk load.
  await exec("ANALYZE public.articles", []);
  await exec("ANALYZE public.glossary", []);
  console.log("ANALYZE done");
}

await main();
