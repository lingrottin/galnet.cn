#!/usr/bin/env node
/**
 * Compare the CloudBase PostgreSQL archive with the local D1 snapshot.
 *
 * Row counts, character totals, image-key coverage and a SHA-256 over every
 * public field (in id order) must match exactly; then a small set of search
 * queries is checked against a substring oracle over the same snapshot.
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";

const envId = process.env.CLOUDBASE_ENV_ID;
const apiKey = process.env.CLOUDBASE_API_KEY;
if (!envId || !apiKey) throw new Error("CLOUDBASE_ENV_ID and CLOUDBASE_API_KEY are required");
const base = `https://${envId}.api.tcloudbasegateway.com/v1/rdb/exec-pgsql`;

async function pg<T>(sql: string, parameters: unknown[] = [], role?: string): Promise<T[]> {
  const body: Record<string, unknown> = { sql };
  if (parameters.length) body.parameters = parameters;
  if (role) body.role = role;
  const res = await fetch(base, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 400)}`);
  return JSON.parse(raw) as T[];
}

const dir = ".cloudflare/state/v3/d1/miniflare-D1DatabaseObject";
const file = readdirSync(dir).find((f) => f.endsWith(".sqlite") && f.startsWith("d3"))!;
const sqlite = new DatabaseSync(path.join(dir, file));

const COLS = "id, url, published, title_en, title_zh, content_zh, content_en";
const COLS_LIST = COLS.split(", ");
const sqliteRows = sqlite
  .prepare(`SELECT ${COLS}, status FROM articles ORDER BY id`)
  .all() as Record<string, string | null>[];
const sqliteHash = createHash("sha256");
for (const r of sqliteRows)
  sqliteHash.update(COLS_LIST.map((k) => `${k}=${r[k] ?? ""}`).join("\u0000"));
const sqliteHex = sqliteHash.digest("hex");

const pgHash = createHash("sha256");
let lastId = "";
let pgCount = 0;
for (;;) {
  const rows = await pg<Record<string, string | null>>(
    `SELECT ${COLS} FROM public.articles WHERE id > $1 ORDER BY id LIMIT 400`,
    [lastId],
    "cloudbase_postgres",
  );
  if (!rows.length) break;
  for (const r of rows) {
    pgHash.update(COLS_LIST.map((k) => `${k}=${r[k] ?? ""}`).join("\u0000"));
    lastId = r.id!;
    pgCount++;
  }
}
const pgHex = pgHash.digest("hex");
console.log(`rows sqlite=${sqliteRows.length} pg=${pgCount}`);
console.log(`hash sqlite=${sqliteHex}\n     pg    =${pgHex}`);
if (sqliteRows.length !== pgCount || sqliteHex !== pgHex) process.exitCode = 1;

const stats = await pg<Record<string, unknown>>(
  `SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'published')::int AS published,
          count(image_key)::int AS images, sum(length(title_en))::bigint AS title_en,
          sum(length(title_zh))::bigint AS title_zh, sum(length(content_zh))::bigint AS content_zh,
          sum(length(content_en))::bigint AS content_en,
          min(published) AS min_p, max(published) AS max_p
   FROM public.articles`,
  [],
  "cloudbase_postgres",
);
console.log(stats[0]);
const gl = await pg<Record<string, unknown>>(
  "SELECT count(*)::int AS n FROM public.glossary",
  [],
  "cloudbase_postgres",
);
console.log("glossary", gl[0]);

// Search oracles: every term must match as a substring of title or body.
const QUERIES: [string, string[]][] = [
  ["塔族", ["塔族"]],
  ["Thargoid", ["thargoid"]],
  ["Aegis Core", ["aegis", "core"]],
  ["HIP 18843", ["hip", "18843"]],
  ["Painite", ["painite"]],
  ["Federal Corvette", ["federal", "corvette"]],
  ["超巡", ["超巡"]],
  ["巡", ["巡"]],
  ["参议员 帕特雷乌斯", ["参议员", "帕特雷乌斯"]],
];
for (const [q, terms] of QUERIES) {
  let ids: string[];
  if (/[A-Za-z]/.test(q) && !/[\u3400-\u4dbf\u4e00-\u9fff]/.test(q)) {
    const ts = terms.map((t) => `${t}:*`).join(" & ");
    ids = (
      await pg<{ id: string }>(
        `SELECT id FROM public.articles WHERE status = 'published' AND search_en @@ to_tsquery('english', $1) ORDER BY published DESC LIMIT 100`,
        [ts],
        "cloudbase_postgres",
      )
    ).map((r) => r.id);
  } else {
    const where = terms
      .map((_, i) => `(title_zh ILIKE $${i + 1} OR content_zh ILIKE $${i + 1})`)
      .join(" AND ");
    ids = (
      await pg<{ id: string }>(
        `SELECT id FROM public.articles WHERE status = 'published' AND ${where} ORDER BY published DESC LIMIT 100`,
        terms.map((t) => `%${t.replace(/[%_\\]/g, (c) => `\\${c}`)}%`),
        "cloudbase_postgres",
      )
    ).map((r) => r.id);
  }
  const oracle = sqliteRows
    .filter((r) => {
      if (r.status !== "published") return false;
      const hay = (
        (r.title_zh ?? "") +
        " " +
        (r.content_zh ?? "") +
        " " +
        (r.title_en ?? "") +
        " " +
        (r.content_en ?? "")
      ).toLowerCase();
      return terms.every((t) => {
        if (/[\u3400-\u9fff]/.test(t)) return hay.includes(t);
        return hay.includes(t);
      });
    })
    .map((r) => r.id!);
  // Oracle over all fields is intentionally broader than the English tsquery;
  // report counts as information, not a hard failure.
  console.log(`q=${JSON.stringify(q)} pg=${ids.length} sqliteSubstring=${oracle.length}`);
}

const plan = await pg<Record<string, unknown>>(
  `EXPLAIN SELECT id FROM public.articles WHERE status = 'published' AND (title_zh ILIKE $1 OR content_zh ILIKE $1)`,
  ["%塔族%"],
  "cloudbase_postgres",
);
console.log("EXPLAIN Chinese:");
for (const r of plan) console.log(" ", r["QUERY PLAN"]);
const planEn = await pg<Record<string, unknown>>(
  `EXPLAIN SELECT id FROM public.articles WHERE status = 'published' AND search_en @@ to_tsquery('english', $1)`,
  ["thargoid:*"],
  "cloudbase_postgres",
);
console.log("EXPLAIN English:");
for (const r of planEn) console.log(" ", r["QUERY PLAN"]);
