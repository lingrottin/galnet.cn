/**
 * The sitemap's data file.
 *
 * The sitemap is not built when a crawler asks for it. The PostgreSQL
 * instance bills by *active window*: a five-minute window in which the
 * database is touched at all costs a fixed 0.5 CU, whether that window saw one
 * statement or four thousand. A sitemap built per request walks the whole
 * `articles` table — 3,490 rows — so every crawler visit risked turning a
 * cheap page view into a billed window.
 *
 * The archive changes only when an article is published, which Frontier does
 * every three or four days. So the file is generated then, and served from
 * storage afterwards. The crawl of the archive then costs nothing at all.
 *
 * The file holds one entry per line, tab-separated, and does not contain a
 * host: the route applies the request's origin, so the same file serves the
 * canonical domain and the backup domain — the same reason the canonical
 * links and the RSS feed derive from the request rather than from a setting.
 */
import { sql } from "./store.ts";
import { cloudbaseConfig, storageUploadHeaders } from "./config.ts";

/** The storage bucket the file is written to and read from. */
export const SITEMAP_BUCKET = "galnet-sitemap";

/** The object name inside the bucket. */
export const SITEMAP_OBJECT = "sitemap.txt";

interface Row {
  id: string;
  published: string;
  updated_at: string;
  image_key: string | null;
}

/**
 * Build the sitemap's data file from the database.
 *
 * The whole archive is read in one statement, paged with a keyset cursor
 * because the gateway caps a response at 1000 rows. An offset would shift
 * whenever a row is inserted, and this runs while the pipeline may be
 * publishing.
 */
export async function buildSitemapEntries(): Promise<string> {
  const rows: Row[] = [];
  for (let last: { published: string; id: string } | null = null; ;) {
    const page: Row[] = await sql<Row>(
      last
        ? `SELECT id, published, updated_at, image_key FROM articles
           WHERE status = 'published' AND (published, id) < ($1, $2)
           ORDER BY published DESC, id DESC LIMIT 1000`
        : `SELECT id, published, updated_at, image_key FROM articles
           WHERE status = 'published'
           ORDER BY published DESC, id DESC LIMIT 1000`,
      last ? [last.published, last.id] : [],
    );
    rows.push(...page);
    if (page.length < 1000) break;
    const tail = page[page.length - 1]!;
    last = { published: tail.published, id: tail.id };
  }

  const lines: string[] = [];

  // The month pages, derived from the same rows rather than a second query.
  const months = new Set(rows.map((r) => r.published.slice(0, 7)));
  for (const ym of [...months].sort()) {
    const [year, month] = ym.split("-");
    lines.push(`M\t${year}\t${month}`);
  }

  for (const row of rows) {
    lines.push(`A\t${row.published}\t${row.id}\t${row.updated_at}\t${row.image_key ?? ""}`);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Upload the generated file to storage.
 *
 * The bucket comes from the migration in `cloudbase/migrations`, the same way
 * `galnet-images` does — the storage API has no bucket-creation call, so the
 * bucket is a schema change rather than an API call.
 *
 * Unlike the banners, this file is *not* immutable: it is rewritten every time
 * the pipeline publishes. The cache lifetime is therefore short, and matched
 * to the route's own five-minute TTL — the route would not serve a newer file
 * than that anyway, so a longer lifetime on the object would buy nothing.
 */
export async function publishSitemap(entries: string): Promise<void> {
  const { gatewayBase, apiKey } = cloudbaseConfig();

  const res = await fetch(`${gatewayBase}/v1/storages/object/${SITEMAP_BUCKET}/${SITEMAP_OBJECT}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      // Storage defaults objects to `no-cache`, which forces a revalidation on
      // every read. The route reads this file once per five minutes at most.
      ...storageUploadHeaders("text/plain; charset=utf-8", "public, max-age=300"),
    },
    body: entries,
  });
  if (!res.ok) {
    throw new Error(
      `sitemap upload failed (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
}

/**
 * Read the generated file back.
 *
 * Used by the sitemap route. In production the object is served from the
 * bucket's public domain, so no credentials are needed for the read — but
 * the file may not exist yet, and the caller has to handle that.
 *
 * In development there is no CloudBase at all, so the file is read from the
 * working directory instead. `pnpm sitemap --local` writes it there.
 */
export async function readSitemap(): Promise<string | null> {
  const hasCloudbase = Boolean(process.env.CLOUDBASE_ENV_ID && process.env.CLOUDBASE_API_KEY);

  if (!hasCloudbase) {
    const { readFile } = await import("node:fs/promises");
    const path = await import("node:path");
    try {
      return await readFile(path.join(process.cwd(), "sitemap-articles.txt"), "utf8");
    } catch {
      return null;
    }
  }

  const { envId } = cloudbaseConfig();
  const res = await fetch(
    `https://${envId}.storage.tcloudbase.com/${SITEMAP_BUCKET}/${SITEMAP_OBJECT}`,
  );
  if (!res.ok) return null;
  return await res.text();
}
