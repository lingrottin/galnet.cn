/**
 * The automated update pipeline.
 *
 * One cron invocation does a full pass: look at the feed, queue what is new, and
 * translate a bounded number of articles. Splitting detection and translation
 * into two schedules would need the queue to be durable across invocations and
 * would let a translation failure sit unnoticed; at this volume a single pass is
 * both simpler and easier to reason about.
 *
 * The bound matters. A Worker invocation has a wall-clock limit, and a model call
 * on a long article takes tens of seconds; a pass that tried to drain an arbitrary
 * backlog would be killed partway through, and the killed article would be
 * reclaimed and retried forever. So each pass handles at most `PER_RUN` articles
 * and leaves the rest for the next one.
 *
 * The 20-item RSS window is about two and a half months of articles. If the
 * pipeline ever stops for longer than that, the feed's oldest entry will be newer
 * than the newest stored article and articles in between would be skipped
 * silently — so that gap is detected and reported rather than papered over.
 */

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
  slugOf,
} from "./db.ts";
import { fetchFeed, type FeedItem } from "./feed.ts";
import { loadGlossary, translateArticle, type Usage } from "./translate.ts";

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

/** Articles translated per invocation. Roughly three minutes of work. */
const PER_RUN = 2;

export interface PipelineEnv {
  DB: D1Database;
  IMAGES: R2Bucket;
  QWEN_API_KEY?: string;
  QWEN_BASE_URL?: string;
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
}

/**
 * Download the banner and store it content-addressed.
 *
 * The R2 key is the SHA-256 of the bytes, the same scheme the archive import
 * uses, so an image that has been seen before (a reused Frontier graphic is
 * common — one banner covered 30 articles) costs no upload and no storage.
 *
 * Uploaded only after a translation succeeds. Uploading first would leave an
 * object behind for every rejected article; content-addressing makes that
 * harmless but not free, and the ordering is no harder.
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

/**
 * Work one claimed article. Returns false when the queue is empty.
 */
async function processOne(
  env: PipelineEnv,
  report: RunReport,
  glossary: Awaited<ReturnType<typeof loadGlossary>>,
): Promise<boolean> {
  const claim = await claimNext(env.DB);
  if (!claim) return false;

  let fetched;
  try {
    fetched = await fetchArticle(claim.url, USER_AGENT);
  } catch (err) {
    // Three passes, not three retries: the cron interval is the backoff, so a
    // transient Frontier outage is given about nine hours before the row is
    // given up on. Both failures share this path because a truncated response
    // and a missing selector are the same thing from here — a page we could not
    // read — and only repetition tells an outage apart from a redesign.
    const message = `fetch: ${(err as Error).message}`;
    if (claim.attempts >= 3) await reject(env.DB, claim.id, message);
    else await release(env.DB, claim.id, message);
    report.skipped.push(`${claim.id} (${message})`);
    return true;
  }

  if (!fetched) {
    const message = "body not found (article layout changed?)";
    if (claim.attempts >= 3) {
      await reject(env.DB, claim.id, message);
      report.rejected.push(`${claim.id} (${message})`);
    } else {
      await release(env.DB, claim.id, message);
      report.skipped.push(`${claim.id} (${message})`);
    }
    return true;
  }

  // Fetch the image before translating so a broken banner is not discovered
  // after the model has been paid for.
  const bannerUrl = fetched.bannerUrl;
  const imageBytes = bannerUrl ? await fetchImageBytes(bannerUrl) : null;

  await saveSource(env.DB, claim.id, {
    titleEn: fetched.title || claim.titleEn,
    contentEn: fetched.content,
  });

  const { result, outcomes, usage } = await translateArticle(
    {
      apiKey: env.QWEN_API_KEY ?? "",
      baseUrl: env.QWEN_BASE_URL,
      model: env.TRANSLATE_MODEL,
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
    await reject(env.DB, claim.id, detail || "translation failed");
    report.rejected.push(`${claim.id} (${detail})`);
    return true;
  }

  if (imageBytes) {
    const key = await sha256Hex(imageBytes);
    await env.IMAGES.put(key, imageBytes, {
      httpMetadata: { contentType: "image/webp" },
    });
    await env.DB.prepare(`UPDATE articles SET image_key = ? WHERE id = ?`)
      .bind(key, claim.id)
      .run();
  }

  await publish(env.DB, claim.id, {
    titleZh: result.titleZh,
    contentZh: result.contentZh,
    model: env.TRANSLATE_MODEL ?? "qwen3.8-flash",
    gates: result.gates,
  });
  report.published.push(claim.id);
  return true;
}

/** Run one full pass. Exported so both the cron handler and a manual route can call it. */
export async function runPipeline(env: PipelineEnv): Promise<RunReport> {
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
  };

  // Reclaim before looking at the feed, so an article abandoned by a killed pass
  // is eligible again in this one.
  report.reclaimed = await reclaimStale(env.DB);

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
      env.DB,
      items.map((i) => ({ url: i.url, title: i.title, published: i.published })),
    );

    // The feed is capped at 20 items. If its oldest entry is newer than the
    // newest article we hold, articles were published during downtime that the
    // feed can no longer show us, and the paginated archive is the only way to
    // recover them.
    const newest = await newestPublished(env.DB);
    const oldestInFeed = items[items.length - 1]!.published;
    if (newest && oldestInFeed > newest) {
      report.gap = { from: newest, to: oldestInFeed };
    }
  }

  if (!env.QWEN_API_KEY) {
    report.error = report.error ?? "QWEN_API_KEY is not configured";
    return report;
  }

  const glossary = await loadGlossary(env.DB);
  for (let i = 0; i < PER_RUN; i++) {
    // Returns false when the queue is empty, which is the normal case.
    if (!(await processOne(env, report, glossary))) break;
  }

  return report;
}

/** Log a report in a shape that is readable in `wrangler tail`. */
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
        ` — articles in between need the archive backfill (node scripts/backfill.ts)`,
    );
  }
  if (report.usage.promptTokens) {
    lines.push(
      `tokens: ${report.usage.promptTokens} in (${report.usage.cachedTokens} cached) / ${report.usage.completionTokens} out`,
    );
  }
  if (report.error) lines.push(`error: ${report.error}`);
  return lines.join("\n");
}

/** Exported for the backfill script and for tests. */
export { slugOf };
