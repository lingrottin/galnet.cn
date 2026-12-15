/**
 * The RSS feed.
 *
 * `@astrojs/rss` supplies the XML, but the item list has to come from D1 at
 * request time: the build has no database, so there is nothing to prerender.
 * URLs are built from the request origin, not the configured `site`, so the
 * feed is self-consistent on whichever hostname served it.
 *
 * Twenty items, the same number Frontier's own feed carries, and for the same
 * reason — it is a "what's new" channel, not an archive. Full content is in
 * `content` so a reader gets the article without a second request; the site
 * itself is the place to browse.
 */
import rss from "@astrojs/rss";
import type { APIContext } from "astro";
import { env } from "cloudflare:workers";
import { listRecent } from "../lib/articles.ts";

export const prerender = false;

export async function GET(context: APIContext) {
  const articles = await listRecent(env.DB, 20);

  return rss({
    title: "GalNet 中文档案",
    description:
      "Elite Dangerous 的 GalNet 新闻中文档案，收录 3301 年至今的全部文章，中英对照，可搜索、可按年月浏览，并提供公开 JSON API。",
    site: context.url.origin,
    // The in-universe date, not the wall clock: the newest article is the
    // archive's own notion of "now", and using the request time would tell
    // subscribers the feed changed every time it was fetched.
    customData: articles[0]
      ? `<lastBuildDate>${rfc822(articles[0].published)}</lastBuildDate>`
      : "",
    items: articles.map((a) => ({
      title: a.titleZh,
      link: `/article/${a.id}`,
      pubDate: articleDate(a.published),
      description: flatten(a.lead),
      // The banner, when there is one. Content-addressed, so the URL is stable.
      customData: a.imageKey
        ? `<enclosure url="${new URL(`/img/${a.imageKey}`, context.url.origin)}" type="image/webp" length="0"/>`
        : "",
    })),
    xmlns: { atom: "http://www.w3.org/2005/Atom" },
  });
}

/** GalNet dates are 'YYYY-MM-DD' and stamped at midnight UTC. */
function articleDate(published: string): Date {
  return new Date(`${published}T00:00:00Z`);
}

/**
 * RFC 822, which is what RSS 2.0 requires.
 *
 * `Date.prototype.toString()` is *not* that: it is implementation-defined and
 * carries a localised timezone name. astro/rss formats <pubDate> itself but
 * takes `customData` verbatim, so a raw Date here emitted
 * "Sat Dec 10 3312 00:00:00 GMT+0000 (协调世界时)" — and that year-3312 Date is
 * itself a consequence of GalNet's calendar, not a bug.
 */
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function rfc822(published: string): string {
  const d = articleDate(published);
  const pad = (n: number): string => String(n).padStart(2, "0");
  // Built from UTC parts rather than toUTCString() so the output does not shift
  // with the build machine's locale.
  return `${DAYS[d.getUTCDay()]}, ${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} GMT`;
}

/** The stored lead keeps paragraph breaks; a feed description is one line. */
function flatten(s: string): string {
  return s.replace(/\s*\n\s*/g, " ").trim();
}
