/**
 * The sitemap.
 *
 * Built as a route rather than with @astrojs/sitemap, because that integration
 * collects prerendered routes at build time and every page here is dynamic —
 * the build has no D1, so it would have produced a sitemap with four URLs in it.
 *
 * 3,416 articles is small enough for a single file: the spec's limit is 50,000
 * URLs and 50 MB uncompressed, and this is about 250 KB.
 */
import type { APIContext } from "astro";
import { sql } from "../lib/pg.ts";

export const prerender = false;

interface Row {
  id: string;
  published: string;
  updated_at: string;
  image_key: string | null;
}

export async function GET(context: APIContext): Promise<Response> {
  const site = context.url.origin;

  // Static pages first: they change least and are the ones a crawler should
  // find before it starts on the archive.
  const staticPaths: { path: string; changefreq: string; priority: string }[] = [
    { path: "/", changefreq: "daily", priority: "1.0" },
    { path: "/archive", changefreq: "weekly", priority: "0.8" },
    { path: "/about", changefreq: "monthly", priority: "0.5" },
    { path: "/api", changefreq: "monthly", priority: "0.4" },
    { path: "/search", changefreq: "monthly", priority: "0.3" },
  ];

  // exec-pgsql caps a single response at 1000 rows, so keyset-paginate.
  // The whole table is only a few thousand rows and the sitemap is cached.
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
    last = page[page.length - 1]!;
  }
  const url = (path: string): string => new URL(path, site).toString();

  const parts: string[] = [`<?xml version="1.0" encoding="UTF-8"?>`];
  parts.push(
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">`,
  );

  for (const page of staticPaths) {
    parts.push(
      `<url><loc>${url(page.path)}</loc><changefreq>${page.changefreq}</changefreq><priority>${page.priority}</priority></url>`,
    );
  }

  // Month pages, derived from the articles rather than a second query.
  const months = new Set(rows.map((r) => r.published.slice(0, 7)));
  for (const ym of months) {
    const [year, month] = ym.split("-");
    parts.push(
      `<url><loc>${url(`/archive/${year}/${month}`)}</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>`,
    );
  }

  for (const row of rows) {
    const lastmod = row.updated_at.slice(0, 10);
    const image = row.image_key
      ? `<image:image><image:loc>${url(`/img/${row.image_key}`)}</image:loc></image:image>`
      : "";
    parts.push(
      `<url><loc>${url(`/article/${row.id}`)}</loc><lastmod>${lastmod}</lastmod>` +
        `<changefreq>yearly</changefreq><priority>0.7</priority>${image}</url>`,
    );
  }

  parts.push("</urlset>");

  return new Response(parts.join("\n"), {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      // A sitemap changes only when an article is added, which is every few
      // days. Six hours is well under that and keeps the response cheap.
      "Cache-Control": "public, max-age=3600, s-maxage=21600",
    },
  });
}
