/**
 * Fetch one GalNet article from the Frontier site and extract what the archive
 * stores.
 *
 * This is the Worker-side counterpart of the crawler's `page.ts` + `render.ts`.
 * The article page is the only source of two of the four fields:
 *
 *   - the body. The RSS `<description>` also carries it, but as one `\r\n`-
 *     delimited blob rather than the page's `<p>` elements, so a body taken from
 *     the feed would not line up with the 3,416 already stored.
 *   - the banner. The feed has no image at all, in any form; the page's masthead
 *     is the only place it exists.
 *
 * Everything else (title, publication date) comes from the feed, because the
 * feed's `pubDate` is the unambiguous in-universe date while the page's
 * `<time datetime="10 December 3312">` needs a locale-sensitive parse.
 */

const ARTICLE_BODY = "div.v-news-galnet-article div.v-news-galnet-article__body";
const MASTHEAD_IMG = "div.v-news-galnet-article__masthead img";

/** Frontier's image CDN. The path is a base64 JSON descriptor, not a filename. */
const IMAGE_HOST = "image-service.zaonce.net";

export interface ExtractedArticle {
  title: string;
  /** Plain text, paragraphs separated by a blank line. No Markdown syntax. */
  content: string;
  /** The Frontier banner URL at the same 1280px width the archive uses. */
  bannerUrl: string | null;
}

/**
 * A `<br>` becomes a bare newline.
 *
 * The archive stored a Markdown hard break (two trailing spaces) for these, but
 * the site splits bodies on blank lines and does not render Markdown, so the
 * spaces are invisible. Checked against six live articles: with the archive's
 * trailing whitespace and turndown escapes normalized away, this extraction is
 * byte-equal on all of them. New articles therefore store the cleaner form.
 *
 * Nothing else needs handling. A GalNet body is only ever `<p>` elements — no
 * headings, lists, links or emphasis occur anywhere in 3,416 stored articles —
 * so turndown's escaping (it wrote `\*` where Frontier has a bare asterisk) is
 * the one artefact deliberately not reproduced.
 */
function extractBody(body: Element): string {
  const paragraphs: string[] = [];

  for (const p of body.querySelectorAll("p")) {
    const pieces: string[] = [];
    const walk = (node: Node): void => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3 /* text */) {
          pieces.push(child.textContent ?? "");
        } else if (child.nodeType === 1 /* element */) {
          const el = child as Element;
          if (el.localName === "br") pieces.push("\n");
          else walk(el);
        }
      }
    };
    walk(p);

    // Collapse the whitespace inside a line but keep the line breaks: the source
    // HTML is indented, so raw text carries runs of spaces that are not content.
    const text = pieces
      .join("")
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .filter((line) => line.length > 0)
      .join("\n");
    if (text) paragraphs.push(text);
  }

  return paragraphs.join("\n\n");
}

/**
 * The banner, at listing width.
 *
 * The masthead serves a 3840px-wide rendering of the same source image the
 * listing shows at 1280px. Both URLs are a base64 JSON descriptor
 * `{bucket, key, edits:{resize:{width}}}`, so the listing URL is exactly the
 * masthead URL with one number changed — verified byte-identical against the
 * live 3312 listing. Rebuilding it means the pipeline never has to load the
 * paginated listing page, which is 3 MB and would be the most expensive request
 * in the whole flow.
 *
 * Returns null rather than throwing when the shape differs: an article without a
 * banner is a normal outcome (35 in the archive have none), and a changed CDN
 * format must not stop the body from being published.
 */
export function listingBannerUrl(mastheadSrc: string): string | null {
  const url = new URL(mastheadSrc);
  if (url.hostname !== IMAGE_HOST) return null;

  const token = url.pathname.split("/").filter(Boolean).pop();
  if (!token) return null;

  let descriptor: {
    bucket?: string;
    key?: string;
    edits?: { resize?: { width?: number; fit?: string } };
  };
  try {
    descriptor = JSON.parse(atob(token));
  } catch {
    return null;
  }
  if (!descriptor.edits?.resize) return null;
  descriptor.edits.resize.width = 1280;

  const encoded = btoa(JSON.stringify(descriptor));
  return `https://${IMAGE_HOST}/${encoded}`;
}

export async function fetchArticle(
  url: string,
  userAgent: string,
): Promise<ExtractedArticle | null> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": userAgent,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "en-GB,en;q=0.9",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);

  const html = await res.text();
  const { parseHTML } = await import("linkedom");
  const { document } = parseHTML(html);

  const body = document.querySelector(ARTICLE_BODY);
  if (!body) return null;

  const heading = document.querySelector("div.v-news-galnet-article h1");
  const title = (heading?.textContent ?? "").trim();
  const masthead = document.querySelector(MASTHEAD_IMG) as HTMLImageElement | null;

  // The masthead is cropped by a CSS mask that fades its bottom half, and its
  // `src` is the 3840px variant; the listing's 1280px one is derived from it.
  const rawSrc = masthead?.getAttribute("src") ?? "";

  return {
    title,
    content: extractBody(body),
    bannerUrl: rawSrc ? listingBannerUrl(rawSrc) : null,
  };
}
