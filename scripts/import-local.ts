/**
 * Apply import.sql to the local miniflare D1 file.
 *
 * `wrangler d1 execute --local` cannot find the database: wrangler 4.173 reads
 * `wrangler.jsonc`, and this project's bindings live in `cloudflare.config.ts`
 * for the Vite plugin. The emulated D1 is still an ordinary SQLite file under
 * `.cloudflare/state`, so applying the same SQL to it directly reaches the same
 * database `astro dev` reads.
 *
 *   node scripts/import-local.ts [--file import.sql]
 */
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const argOf = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

const DIR = path.resolve(argOf("--state", ".cloudflare/state"));
const FILE = path.resolve(argOf("--file", "import.sql"));

const d1Dir = path.join(DIR, "v3/d1/miniflare-D1DatabaseObject");
const dbFile = readdirSync(d1Dir).find((f) => f.endsWith(".sqlite") && f.startsWith("d3"));
if (!dbFile) {
  console.error(`No D1 database under ${d1Dir}`);
  process.exit(1);
}

const dbPath = path.join(d1Dir, dbFile);
const sql = readFileSync(FILE, "utf8");

const db = new DatabaseSync(dbPath);
const before = db.prepare("SELECT count(*) AS c FROM articles").get() as { c: number };

// The generated file has no BEGIN/COMMIT: D1 rejects explicit transaction
// statements because it wraps an uploaded script in its own. One exec here is
// still atomic — node:sqlite runs the whole string as a single transaction.
db.exec(sql);

const after = db.prepare("SELECT count(*) AS c FROM articles").get() as { c: number };
const glossary = db.prepare("SELECT count(*) AS c FROM glossary").get() as { c: number };
const fts = db.prepare("SELECT count(*) AS c FROM articles_fts").get() as { c: number };
const en = db.prepare("SELECT count(*) AS c FROM en_fts").get() as { c: number };

console.log(`${dbPath}`);
console.log(`articles: ${before.c} -> ${after.c}`);
console.log(`glossary: ${glossary.c}`);
console.log(`fts:      ${fts.c}`);
console.log(`en_fts:   ${en.c}`);

for (const [name, n] of [
  ["articles_fts", fts.c],
  ["en_fts", en.c],
]) {
  if (after.c !== n) {
    console.error(`${name} out of step with the base table (${after.c} vs ${n})`);
    process.exitCode = 1;
  }
}
