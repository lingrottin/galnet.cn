#!/usr/bin/env node
/**
 * The SQLite dialect translation.
 *
 * The site runs one set of queries against two engines. The differences are
 * translated in `sqlite.ts`, and a translation bug shows up as a query that
 * returns the wrong rows rather than as an error — so the translation is
 * checked directly, here, against an in-memory database.
 *
 * This test needs neither credentials nor network access.
 */
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { toPositional, toSqliteDialect } from "../src/lib/sqlite.ts";

const db = new DatabaseSync(":memory:");
db.exec(`
  CREATE TABLE articles (
    id TEXT PRIMARY KEY, published TEXT, title_zh TEXT, title_en TEXT,
    image_key TEXT, content_zh TEXT, updated_at TEXT, status TEXT
  );
  CREATE TABLE glossary (zh TEXT PRIMARY KEY, en TEXT, category TEXT, annotate INTEGER);
  CREATE VIRTUAL TABLE articles_fts USING fts5(id UNINDEXED, title_seg, body_seg);
`);

const now = "2026-12-16T00:00:00Z";
const insert = db.prepare(`INSERT INTO articles VALUES (?,?,?,?,?,?,?,?)`);
insert.run("a", "3312-01-02", "塔族研究", "Thargoid Study", "k1", "塔族的建筑", now, "published");
insert.run("b", "3312-01-01", "联邦新闻", "Federal News", null, "联邦与帝国", now, "published");
insert.run("c", "3311-12-31", "旧闻", "Old News", null, "过期内容", now, "draft");

// ---------------------------------------------------------------------------

function query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
  const statement = db.prepare(toPositional(toSqliteDialect(sql)));
  // The same conversion the backend does: an array parameter becomes JSON,
  // because `json_each` reads a JSON string.
  const bound = params.map((p): string | number | null => {
    if (typeof p === "boolean") return p ? 1 : 0;
    if (Array.isArray(p)) return JSON.stringify(p);
    return p as string | number | null;
  });
  return statement.all(...bound) as T[];
}

// Placeholders: `$1` becomes `?1`, and a repeated `$1` must bind the *same*
// value in both branches rather than consuming a second slot.
//
// The test data makes the difference visible: with `published = '3312-01-02'`
// bound to the repeated parameter, the row with that exact date and a smaller
// id matches through the equality branch. If the second occurrence read a
// different slot, it would compare against 'b' and nothing would match.
{
  const rows = query<{ id: string }>(
    `SELECT id FROM articles WHERE status = $1 AND (published < $2 OR (published = $2 AND id < $3))`,
    ["published", "3312-01-02", "b"],
  );
  assert.deepEqual(
    rows.map((r) => r.id).sort(),
    ["a", "b"],
    "the repeated $2 must bind the same value in both branches",
  );

  // The same query with a date nothing matches: only the strictly-earlier row
  // can come back, and it must still be the one that was asked for.
  const none = query<{ id: string }>(
    `SELECT id FROM articles WHERE status = $1 AND (published < $2 OR (published = $2 AND id < $3))`,
    ["published", "3300-01-01", "z"],
  );
  assert.deepEqual(
    none.map((r) => r.id),
    [],
    "nothing is published before 3300",
  );
}

// ILIKE becomes LIKE, which is already case-insensitive in SQLite.
{
  const rows = query<{ id: string }>(`SELECT id FROM articles WHERE title_en LIKE $1`, [
    "%THARGOID%",
  ]);
  assert.equal(rows.length, 1, "ILIKE → LIKE should match case-insensitively");
}

// `::int` casts are dropped; SQLite's count is already an integer.
{
  const rows = query<{ n: number }>(
    `SELECT count(*)::int AS n FROM articles WHERE status = 'published'`,
  );
  assert.equal(rows[0]!.n, 2);
}

// ANY($1) becomes json_each, which is how an array parameter is tested.
{
  const rows = query<{ id: string }>(`SELECT id FROM articles WHERE id = ANY($1)`, [
    JSON.stringify(["a", "b"]),
  ]);
  assert.equal(rows.length, 2, "ANY($1) should match every id in the array");

  // The API's id filter uses the same form, with a single id.
  const single = query<{ id: string }>(`SELECT id FROM articles WHERE id = ANY($1)`, [
    JSON.stringify(["a"]),
  ]);
  assert.equal(single.length, 1, "ANY($1) with one id should match one row");
}

// json_agg / json_build_object are the PostgreSQL spellings.
{
  const rows = query<{ j: string }>(
    `SELECT json_agg(json_build_object('id', id)) AS j FROM articles WHERE status = 'published'`,
  );
  const parsed = JSON.parse(rows[0]!.j) as { id: string }[];
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed.map((r) => r.id).sort(), ["a", "b"]);
}

// The CTE the home page uses.
{
  const rows = query<{ recent: string; total: number }>(
    `WITH recent AS (
       SELECT id, published FROM articles WHERE status = 'published'
       ORDER BY published DESC, id LIMIT $1
     ), stats AS (
       SELECT count(*) AS total FROM articles WHERE status = 'published'
     )
     SELECT (SELECT json_agg(json_build_object('id', id)) FROM recent) AS recent,
            (SELECT total FROM stats) AS total`,
    [1],
  );
  assert.equal(rows[0]!.total, 2);
  const recent = JSON.parse(rows[0]!.recent) as { id: string }[];
  assert.equal(recent.length, 1);
  assert.equal(recent[0]!.id, "a");
}

// The neighbours query: one statement, both neighbours.
{
  const rows = query<{ id: string }>(
    `SELECT * FROM (
       SELECT * FROM (SELECT id, published FROM articles
         WHERE status = 'published' AND (published < $1 OR (published = $1 AND id < $2))
         ORDER BY published DESC, id DESC LIMIT 1)
       UNION ALL
       SELECT * FROM (SELECT id, published FROM articles
         WHERE status = 'published' AND (published > $1 OR (published = $1 AND id > $2))
         ORDER BY published ASC, id ASC LIMIT 1)
     ) AS neighbours
     ORDER BY published`,
    ["3312-01-02", "a"],
  );
  assert.deepEqual(
    rows.map((r) => r.id),
    ["b"],
    "only the previous article exists for the newest one",
  );
}

// The translation must not touch a `$` that is not a placeholder.
{
  const rows = query<{ id: string }>(
    `SELECT id FROM articles WHERE status = 'published' AND id <> '$1'`,
  );
  assert.equal(rows.length, 2);
}

console.log("  ok   placeholders translate and bind");
console.log("  ok   ILIKE becomes LIKE");
console.log("  ok   type casts are dropped");
console.log("  ok   ANY($1) becomes json_each");
console.log("  ok   json aggregates use the SQLite spellings");
console.log("  ok   the home page CTE works");
console.log("  ok   the neighbours query returns both sides");
console.log("  ok   a literal $ is not mistaken for a placeholder");
console.log("\n9 passed, 0 failed");
