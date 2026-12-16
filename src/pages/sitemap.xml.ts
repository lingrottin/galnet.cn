/**
 * The sitemap.
 *
 * Built as a route rather than with @astrojs/sitemap, because that integration
 * collects prerendered routes at build time and every page here is dynamic —
 * the build has no database, so it would have produced a sitemap with four
 * URLs in it.
 *
 * ## Why it does not read the database
 *
 * A sitemap is read by every crawler that visits the site, and each read used
 * to walk the whole `articles` table — 3,490 rows, in four paginated
 * statements. The scan itself is fast, but the PostgreSQL instance bills by
 * *active window*: a five-minute window in which the database is touched at
 * all costs a fixed 0.5 CU. A crawler walking the site could therefore turn a
 * cheap page view into a billed window.
 *
 * The sitemap's contents change only when an article is published, which
 * Frontier does every three or four days. So the pipeline generates the file
 * when it publishes, stores it in CloudBase storage, and this route serves it
 * from there. The route reads no database at all.
 *
 * The file holds one entry per line rather than a whole XML document, and the
 * host is applied at request time. That keeps the file independent of the
 * hostname, so the same artifact serves `galnet.cn` and the backup domain —
 * the same reason the RSS feed and the canonical links derive from the
 * request's origin.
 *
 * If the file is missing — a fresh environment that has not run the pipeline
 * yet — the route falls back to a sitemap of the static pages, so a crawler
 * never gets a 404.
 */
import type { APIContext } from "astro";
import { readSitemap } from "../lib/sitemap.ts";

export const prerender = false;

/**
 * The static pages, which are in the sitemap regardless of whether the
 * generated file exists.
 */
const STATIC_PATHS: { path: string; changefreq: string; priority: string }[] = [
  { path: "/", changefreq: "daily", priority: "1.0" },
  { path: "/archive", changefreq: "weekly", priority: "0.8" },
  { path: "/about", changefreq: "monthly", priority: "0.5" },
  { path: "/api", changefreq: "monthly", priority: "0.4" },
  { path: "/search", changefreq: "monthly", priority: "0.3" },
];

/**
 * The generated entries, cached in-process for a short while.
 *
 * The cache has to expire. The file changes when the pipeline publishes, and
 * the pipeline runs in a different process from the web function, so nothing
 * can tell this process that the file has changed. Without an expiry the
 * function would serve the sitemap it read at start-up until it was
 * redeployed — which, on a function that is rarely redeployed, is forever.
 *
 * The lifetime is five minutes: the file changes every few days, the storage
 * read is free, and the response is already cached at the HTTP layer for six
 * hours.
 */
const SITEMAP_TTL_MS = 5 * 60_000;

let cached: { at: number; entries: string[] } | null = null;

async function articleEntries(): Promise<string[]> {
  const now = Date.now();
  if (cached && now - cached.at < SITEMAP_TTL_MS) return cached.entries;

  let entries: string[] = [];
  try {
    const raw = await readSitemap();
    entries = (raw ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    // No generated file yet: the static pages still make a valid sitemap.
    entries = [];
  }

  cached = { at: now, entries };
  return entries;
}

export async function GET(context: APIContext): Promise<Response> {
  const site = context.url.origin;
  const url = (p: string): string => new URL(p, site).toString();

  const parts: string[] = [`<?xml version="1.0" encoding="UTF-8"?>`];
  parts.push(
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">`,
  );

  for (const page of STATIC_PATHS) {
    parts.push(
      `<url><loc>${url(page.path)}</loc><changefreq>${page.changefreq}</changefreq><priority>${page.priority}</priority></url>`,
    );
  }

  for (const entry of await articleEntries()) {
    // Each line is `kind<TAB>…`. `M` is a month archive page and `A` is an
    // article. Keeping both in one file means the route needs one read, and
    // the month pages come from the same snapshot as the articles rather than
    // from a second query that could disagree with it.
    const fields = entry.split("\t");
    const kind = fields[0];

    if (kind === "M") {
      const [, year, month] = fields;
      if (!year || !month) continue;
      parts.push(
        `<url><loc>${url(`/archive/${year}/${month}`)}</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>`,
      );
      continue;
    }

    if (kind === "A") {
      const [, published, id, updatedAt, imageKey] = fields;
      if (!published || !id) continue;
      const lastmod = (updatedAt ?? published).slice(0, 10);
      const image = imageKey
        ? `<image:image><image:loc>${url(`/img/${imageKey}`)}</image:loc></image:image>`
        : "";
      parts.push(
        `<url><loc>${url(`/article/${id}`)}</loc><lastmod>${lastmod}</lastmod>` +
          `<changefreq>yearly</changefreq><priority>0.7</priority>${image}</url>`,
      );
    }
  }

  parts.push("</urlset>");

  return new Response(parts.join("\n"), {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      // The sitemap changes only when an article is added, which is every few
      // days. Six hours is well under that and keeps the response cheap.
      "Cache-Control": "public, max-age=3600, s-maxage=21600",
    },
  });
}
