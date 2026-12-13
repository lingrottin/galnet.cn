/**
 * The Worker entrypoint.
 *
 * @astrojs/cloudflare exports only a `fetch` handler, so a cron trigger would
 * have nothing to call. This module re-exports the adapter's handler and adds
 * `scheduled`, which is the whole reason the project needs its own entrypoint.
 *
 * `worker.entrypoint` in cloudflare.config.ts points here.
 */
import astro from "@astrojs/cloudflare/entrypoints/server";
import { runPipeline, summarize, type PipelineEnv } from "./lib/pipeline/index.ts";

interface ScheduledEnv extends PipelineEnv {
  QWEN_API_KEY?: string;
  QWEN_BASE_URL?: string;
  TRANSLATE_MODEL?: string;
}

export default {
  fetch: astro.fetch,
  async scheduled(
    _controller: ScheduledController,
    env: ScheduledEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    // `waitUntil` rather than awaiting inline: the runtime may end the
    // invocation as soon as the handler returns, and this pass makes several
    // network round trips. Delegating keeps the Worker alive until it finishes.
    ctx.waitUntil(
      (async () => {
        try {
          const report = await runPipeline(env);
          console.log(summarize(report));
        } catch (err) {
          // Never rethrow. A throwing scheduled handler marks the invocation
          // failed, and nothing in the runtime retries it; the next cron pass is
          // the retry, and it needs the Worker to stay healthy.
          console.error(`pipeline failed: ${(err as Error).message}`);
        }
      })(),
    );
  },
};
