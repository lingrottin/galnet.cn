/**
 * The automated update pipeline.
 *
 * One invocation does a full pass: look at the feed, queue what is new, and
 * translate a bounded number of articles. Splitting detection and translation
 * would need a durable queue and would let a failure sit unnoticed.
 *
 * The bound matters. An invocation has a wall-clock limit and a model call on a
 * long article takes tens of seconds; a pass that tried to drain an arbitrary
 * backlog would be killed partway through. So each pass handles at most
 * `PER_RUN` articles and leaves the rest for the next one.
 *
 * The 20-item RSS window is about two and a half months of articles. If the
 * pipeline stops for longer than that, the feed's oldest entry will be newer
 * than the newest stored article and articles in between would be skipped
 * silently — so that gap is detected and reported rather than papered over.
 */
import {
  cloudbaseConfig,
  defaultTranslateModel,
  storageUploadHeaders,
} from "../../src/lib/config.ts";
import { fetchArticle } from "./crawl.ts";
import {
  claimNext,
  enqueue,
  newestPublished,
  publish,
  reclaimStale,
  reject,
  release,
  saveSource,
  setImageKey,
  slugOf,
} from "./db.ts";
import { fetchFeed, type FeedItem } from "./feed.ts";
import { buildSitemapEntries, publishSitemap } from "../../src/lib/sitemap.ts";
import { invalidateCaches } from "../../src/lib/store.ts";
import { loadGlossary, translateArticle, type Usage } from "./translate.ts";

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

/** Articles translated per invocation. Roughly three minutes of work. */
const PER_RUN = 2;

export interface PipelineEnv {
  TRANSLATE_MODEL?: string;
}

export interface RunReport {
  feedItems: number;
  queued: number;
  reclaimed: number;
  published: string[];
  rejected: string[];
  skipped: string[];
  gap: { from: string; to: string } | null;
  usage: Usage;
  error: string | null;
  /** Whether the sitemap was regenerated and uploaded. */
  sitemap: boolean;
  /** Why it was not, when it was not. */
  sitemapError: string | null;
}

/**
 * Download the banner.
 *
 * The key is the SHA-256 of the bytes, the same scheme the archive import
 * uses, so an image seen before (a reused Frontier graphic is common) costs no
 * upload. Uploaded only after a translation succeeds.
 */
async function fetchImageBytes(url: string): Promise<Uint8Array | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "image/webp,image/*;q=0.8" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return null;
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    // A dead banner must not cost us the article: 35 archived articles have none.
    return null;
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Store an immutable banner in PG storage (bucket `galnet-images`). */
async function uploadImage(key: string, bytes: Uint8Array): Promise<void> {
  const { gatewayBase, apiKey } = cloudbaseConfig();
  const res = await fetch(`${gatewayBase}/v1/storages/object/galnet-images/${key}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      // Without this the object is stored as `no-cache`, and every reader
      // re-downloads the whole banner instead of revalidating it. The key is
      // the SHA-256 of the bytes, so the content behind this name can never
      // change and the header is safe to keep for a year.
      ...storageUploadHeaders("image/webp"),
    },
    body: Buffer.from(bytes),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`image upload failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
  }
}

/**
 * Work one claimed article. Returns false when the queue is empty.
 */
async function processOne(
  env: PipelineEnv,
  report: RunReport,
  glossary: Awaited<ReturnType<typeof loadGlossary>>,
): Promise<boolean> {
  const claim = await claimNext();
  if (!claim) return false;

  let fetched;
  try {
    fetched = await fetchArticle(claim.url, USER_AGENT);
  } catch (err) {
    // Three passes, not three retries: the cron interval is the backoff.
    const message = `fetch: ${(err as Error).message}`;
    if (claim.attempts >= 3) await reject(claim.id, message);
    else await release(claim.id, message);
    report.skipped.push(`${claim.id} (${message})`);
    return true;
  }

  if (!fetched) {
    const message = "body not found (article layout changed?)";
    if (claim.attempts >= 3) {
      await reject(claim.id, message);
      report.rejected.push(`${claim.id} (${message})`);
    } else {
      await release(claim.id, message);
      report.skipped.push(`${claim.id} (${message})`);
    }
    return true;
  }

  // Fetch the image before translating so a broken banner is not discovered
  // after the model has been paid for.
  const bannerUrl = fetched.bannerUrl;
  const imageBytes = bannerUrl ? await fetchImageBytes(bannerUrl) : null;

  await saveSource(claim.id, {
    titleEn: fetched.title || claim.titleEn,
    contentEn: fetched.content,
  });

  const { result, outcomes, usage } = await translateArticle(
    {
      apiKey: cloudbaseConfig().apiKey,
      model: env.TRANSLATE_MODEL ?? defaultTranslateModel(),
    },
    glossary,
    { url: claim.url, title: fetched.title || claim.titleEn, content: fetched.content },
  );

  report.usage.promptTokens += usage.promptTokens;
  report.usage.completionTokens += usage.completionTokens;
  report.usage.cachedTokens += usage.cachedTokens;

  if (!result) {
    const detail = outcomes
      .filter((o) => !o.passed)
      .map((o) => `${o.gate}: ${o.detail}`)
      .join("; ");
    await reject(claim.id, detail || "translation failed");
    report.rejected.push(`${claim.id} (${detail})`);
    return true;
  }

  if (imageBytes) {
    try {
      const key = await sha256Hex(imageBytes);
      await uploadImage(key, imageBytes);
      await setImageKey(claim.id, key);
    } catch (err) {
      // A banner failure must not cost the article the model already translated.
      console.error(`image for ${claim.id}: ${(err as Error).message}`);
    }
  }

  await publish(claim.id, {
    titleZh: result.titleZh,
    contentZh: result.contentZh,
    model: env.TRANSLATE_MODEL ?? defaultTranslateModel(),
    gates: result.gates,
  });
  report.published.push(claim.id);
  return true;
}

/** Run one full pass. Exported so both the timer handler and a manual route can call it. */
export async function runPipeline(env: PipelineEnv = {}): Promise<RunReport> {
  const report: RunReport = {
    feedItems: 0,
    queued: 0,
    reclaimed: 0,
    published: [],
    rejected: [],
    skipped: [],
    gap: null,
    usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
    error: null,
    sitemap: false,
    sitemapError: null,
  };

  // Reclaim before looking at the feed, so an article abandoned by a killed
  // pass is eligible again in this one.
  report.reclaimed = await reclaimStale();

  let items: FeedItem[] = [];
  try {
    items = await fetchFeed(USER_AGENT);
  } catch (err) {
    // A feed outage is not a pipeline failure: whatever is already queued can
    // still be translated, and the next pass will see the article again.
    report.error = `feed: ${(err as Error).message}`;
  }
  report.feedItems = items.length;

  if (items.length > 0) {
    report.queued = await enqueue(
      items.map((i) => ({ url: i.url, title: i.title, published: i.published })),
    );

    const newest = await newestPublished();
    const oldestInFeed = items[items.length - 1]!.published;
    if (newest && oldestInFeed > newest) {
      report.gap = { from: newest, to: oldestInFeed };
    }
  }

  const glossary = await loadGlossary();
  for (let i = 0; i < PER_RUN; i++) {
    if (!(await processOne(env, report, glossary))) break;
  }

  if (report.published.length > 0) {
    // The web function caches the archive-wide reads for half a minute. The
    // pipeline runs in a different process, so its cache is not the one that
    // needs dropping — but the two share the same module, and invalidating
    // here keeps that honest if they ever share a process.
    invalidateCaches();

    // The sitemap is regenerated when the archive changes. It is served from
    // storage, so this is what keeps a crawler's visit from making the
    // database active — and an active window is what the instance bills for.
    try {
      const entries = await buildSitemapEntries();
      await publishSitemap(entries);
      report.sitemap = true;
    } catch (err) {
      // The articles are already published; a sitemap failure must not fail
      // the pass. It can be regenerated by hand with `pnpm sitemap`.
      report.sitemapError = (err as Error).message;
    }
  }

  return report;
}

/** Log a report in a shape that is readable in the function logs. */
export function summarize(report: RunReport): string {
  const lines = [
    `feed ${report.feedItems} item(s), queued ${report.queued}, reclaimed ${report.reclaimed}`,
  ];
  if (report.published.length) lines.push(`published: ${report.published.join(", ")}`);
  if (report.rejected.length) lines.push(`rejected: ${report.rejected.join(", ")}`);
  if (report.skipped.length) lines.push(`skipped: ${report.skipped.join(", ")}`);
  if (report.gap) {
    lines.push(
      `GAP: feed's oldest item is ${report.gap.to} but the newest article held is ${report.gap.from}` +
        ` — articles in between need the archive backfill`,
    );
  }
  if (report.usage.promptTokens) {
    lines.push(
      `tokens: ${report.usage.promptTokens} in (${report.usage.cachedTokens} cached) / ${report.usage.completionTokens} out`,
    );
  }
  if (report.error) lines.push(`error: ${report.error}`);
  if (report.sitemap) lines.push("sitemap: regenerated");
  if (report.sitemapError) lines.push(`sitemap failed: ${report.sitemapError}`);
  return lines.join("\n");
}

/** Exported for the backfill script and for tests. */
export { slugOf };
