/**
 * Copy the local harness's accepted translations into the database.
 *
 * `translation-out/<year>/<month>.json` holds one record per article the
 * harness accepted, and every one of them passed the archive gates. This
 * script is the only thing that turns those records into what the site reads.
 *
 * It is deliberately narrow:
 *
 *   - only articles already `published` are touched, so a stray record cannot
 *     publish a draft;
 *   - `content_en`, `title_en` and `published` are never written — the
 *     original is the archive, the translation is the layer on top of it;
 *   - an id that is not in the database is reported, not inserted;
 *   - `UPDATE ... RETURNING id` is the whole test, so the run is idempotent
 *     and needs no separate read.
 *
 * Run it against the local file with `GALNET_DB=sqlite` and against the cloud
 * instance with `GALNET_DB=cloudbase`. The same statements speak both
 * dialects; `store.ts` rewrites the placeholders.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { dialect, invalidateCaches, sql } from "../src/lib/store.ts";

const OUT_DIR = path.resolve("translation-out");

interface TranslatedRecord {
  id: string;
  title_zh: string;
  content_zh: string;
  model?: string | null;
  translated_at?: string | null;
}

interface Options {
  dryRun: boolean;
  limit: number;
}

function parseArgs(argv: string[]): Options {
  return {
    dryRun: argv.includes("--dry-run"),
    limit: argv.includes("--limit")
      ? Number(argv[argv.indexOf("--limit") + 1] ?? Number.POSITIVE_INFINITY)
      : Number.POSITIVE_INFINITY,
  };
}

async function loadRecords(): Promise<TranslatedRecord[]> {
  const records: TranslatedRecord[] = [];
  const years = await readdir(OUT_DIR).catch(() => []);
  for (const year of years) {
    const dir = path.join(OUT_DIR, year);
    if (!(await stat(dir)).isDirectory()) continue;
    for (const file of await readdir(dir)) {
      if (!/^\d{2}\.json$/.test(file)) continue;
      const parsed: unknown = JSON.parse(await readFile(path.join(dir, file), "utf8"));
      if (Array.isArray(parsed)) records.push(...(parsed as TranslatedRecord[]));
    }
  }
  records.sort((a, b) => a.id.localeCompare(b.id));
  return records;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const all = await loadRecords();
  const records = all.slice(
    0,
    options.limit === Number.POSITIVE_INFINITY ? undefined : options.limit,
  );

  console.log(`dialect:  ${dialect()}`);
  console.log(
    `records:  ${all.length}${records.length === all.length ? "" : ` (first ${records.length})`}`,
  );
  if (options.dryRun) console.log("dry run:  no writes");

  const now = new Date().toISOString();
  let written = 0;
  const skipped: string[] = [];

  for (const [index, record] of records.entries()) {
    if (!record.content_zh) {
      skipped.push(`${record.id} (empty translation)`);
      continue;
    }

    const rows = options.dryRun
      ? await sql<{ id: string }>(
          `SELECT id FROM articles WHERE id = $1 AND status = 'published'`,
          [record.id],
        )
      : await sql<{ id: string }>(
          `UPDATE articles
           SET title_zh = $1, content_zh = $2, model = $3, translated_at = $4,
               status = 'published', last_error = NULL, updated_at = $5
           WHERE id = $6 AND status = 'published'
           RETURNING id`,
          [
            record.title_zh,
            record.content_zh,
            record.model ?? null,
            record.translated_at ?? now,
            now,
            record.id,
          ],
        );

    if (rows.length === 0) {
      skipped.push(record.id);
      continue;
    }
    written++;

    if ((index + 1) % 250 === 0) {
      console.log(`  ${index + 1}/${records.length}`);
    }
  }

  if (!options.dryRun) invalidateCaches();

  console.log(`written:  ${written}`);
  if (skipped.length) {
    console.log(`skipped:  ${skipped.length} (${skipped.slice(0, 5).join(", ")})`);
  }
}

await main();
