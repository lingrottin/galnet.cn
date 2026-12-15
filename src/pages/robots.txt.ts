/**
 * robots.txt, built as a route rather than a static file.
 *
 * The Sitemap directive must be absolute, and the same Worker serves both the
 * canonical hostname and the backup one; pointing at a literal host would send
 * crawlers to a domain that may be unreachable. Deriving it from the request
 * origin keeps it self-consistent on both.
 */
import type { APIContext } from "astro";

export const prerender = false;

export async function GET({ url }: APIContext): Promise<Response> {
  const body = `# GalNet 中文档案
#
# Everything is public reading material. The only paths worth excluding are the
# ones that are not pages: search results are generated per query, and the JSON
# API is for machines rather than crawlers.

User-agent: *
Allow: /

# Search results are generated per query; crawling every permutation wastes
# budget and would index pages that are not articles.
Disallow: /search?

# No value in indexing the JSON API, and the rate limit is per client.
Disallow: /api/

Sitemap: ${url.origin}/sitemap.xml
`;
  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
