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
     * `trailingSlash: "ignore"` in astro.config.mjs only governs the Astro
     * router. The two Markdown pages prerender to `about/index.html` and
     * `api/index.html`, and those are served as static assets before the Worker
     * ever runs — so the default `auto-trailing-slash` redirected `/about` to
     * `/about/` with a 307 that Astro could not influence.
     *
     * Dropping the slash keeps one canonical URL per page, matching the
     * sitemap, the canonical tags and the RSS links.
     */
    assets: { htmlHandling: "drop-trailing-slash" },

    /**
     * Off explicitly.
     *
     * Cloudflare enables `<name>.<subdomain>.workers.dev` by default when a
     * Worker has no `domains` or fetch triggers — which is exactly this Worker's
     * situation, since it is served through a custom domain. Leaving it on would
     * publish a second, unbranded URL for the whole archive, outside the
     * canonical host the pages and the API are written against.
     */
    workersDev: false,

    /**
     * Custom domains that serve the Worker.
     *
     * galnet.cn is the canonical home. galnet.enita.cn is the backup used if
     * the primary domain has to be unreachable (e.g. ICP filing); the site is
     * host-agnostic — every dynamic page builds canonical/RSS/sitemap URLs
     * from the request origin — so it needs no separate build.
     */
    domains: ["galnet.cn", { hostname: "galnet.enita.cn", production: true, previews: false }],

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
        // A public identifier, not a secret. Written literally rather than
        // read from the environment: `cf deploy` does not load .env, and a
        // missing id would point the deploy at a database that does not exist.
        id: "1afa8cd5-1848-4f53-8a76-9d1ff7d9bd50",
      }),
      IMAGES: bindings.r2({
        name: "galnet-images",
      }),

      // Pinned because the adapter provisions it automatically and a
      // previous deploy already created it; without the id the next deploy
      // tries to create a second namespace with the same title and fails.
      SESSION: bindings.kv({ id: "fe74f04c240a412e82c63c8552fafd1e" }),
      /**
       * Qwen credentials. Declared as a secret so a deploy never inlines a key
       * into the bundle: the value is set with
       * `wrangler secret put QWEN_API_KEY`.
       */
      QWEN_API_KEY: bindings.secret(),
      // Plain variables, not secrets. Both have defaults in the code — the
      // Beijing endpoint and qwen3.8-flash — so they are overrides rather than
      // credentials, and declaring them as secrets made every deploy fail until
      // optional values had been set.
      QWEN_BASE_URL: bindings.text("https://dashscope.aliyuncs.com/compatible-mode/v1"),
      TRANSLATE_MODEL: bindings.text("qwen3.8-flash"),

      /**
       * The public API's rate limiter.
       *
       * 60 requests per minute per client. The binding counts per Cloudflare
       * location rather than globally, so the real ceiling is higher — which is
       * the intended trade for an unauthenticated read-only endpoint. See
       * src/lib/api/ratelimit.ts.
       */
      API_RATE_LIMITER: bindings.rateLimit({
        // Only needs to be unique within this account, so it is a fixed
        // arbitrary number rather than something to look up.
        namespace: "41020",
        simple: { limit: 60, period: 60 },
      }),
    },
  },
});
