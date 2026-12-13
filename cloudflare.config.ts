/**
 * Cloudflare Worker configuration.
 *
 * @astrojs/cloudflare 15 no longer reads wrangler.jsonc — the Vite-based
 * plugin takes over bindings and the entrypoint, so this file is the single
 * source of truth for the deployed Worker. The D1 `id` is filled in after
 * `wrangler d1 create galnet`; before that, local development works without it
 * and a deploy fails loudly rather than silently pushing a fresh empty database.
 */
import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "galnet-cn",
    compatibilityDate: "2026-12-13",
    // Intl.Segmenter is used by scripts/import.ts at build time, not at
    // runtime, but nodejs_compat is still required for the adapter's own
    // Node built-in use during SSR.
    compatibilityFlags: ["nodejs_compat"],

    observability: { enabled: true },

    /**
     * The adapter exports only `fetch`, so the cron handler needs an entrypoint
     * that re-exports it and adds `scheduled` — see src/worker.ts.
     */
    entrypoint: "./src/worker.ts",

    /**
     * Every three hours.
     *
     * Frontier publishes at most a handful of articles a week, and the pipeline
     * translates two per pass, so this is already far more often than the feed
     * changes: the point is not latency but that a failed pass is retried within
     * a human-scale interval rather than a day. Cron is UTC; the schedule has no
     * in-universe meaning.
     */
    triggers: [triggers.scheduled({ schedule: "0 */3 * * *" })],

    env: {
      DB: bindings.d1({
        name: "galnet",
        // Local development uses the emulated D1 that `wrangler d1 execute
        // --local` writes to; the id is only needed for deploys.
        id: process.env.GALNET_D1_ID || undefined,
      }),
      IMAGES: bindings.r2({
        name: "galnet-images",
      }),
      /**
       * Qwen credentials. Declared as a secret so a deploy never inlines a key
       * into the bundle: the value is set with
       * `wrangler secret put QWEN_API_KEY`.
       */
      QWEN_API_KEY: bindings.secret(),
      QWEN_BASE_URL: bindings.secret(),
      TRANSLATE_MODEL: bindings.secret(),

      /**
       * The public API's rate limiter.
       *
       * 60 requests per minute per client. The binding counts per Cloudflare
       * location rather than globally, so the real ceiling is higher — which is
       * the intended trade for an unauthenticated read-only endpoint. See
       * src/lib/api/ratelimit.ts.
       */
      API_RATE_LIMITER: bindings.rateLimit({
        namespace: "galnet-api",
        simple: { limit: 60, period: 60 },
      }),
    },
  },
});
