/**
 * The Worker's bindings.
 *
 * `@cloudflare/workers-types` declares `Cloudflare.Env` empty and expects the
 * project to merge its own declaration in. That is what this file does, and it
 * must stay in step with `env` in cloudflare.config.ts.
 *
 * `astro:env` is deliberately not used: the database and bucket are bindings, not
 * environment variables, and the env schema validates at build time when these
 * only exist at runtime.
 */
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    IMAGES: R2Bucket;
    API_RATE_LIMITER?: RateLimit;
  }
}
