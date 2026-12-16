# AGENTS.md

## Project overview

`galnet-cn` is the Astro frontend and CloudBase service for [GalNet.cn](https://galnet.cn), a
Chinese archive of Elite Dangerous in-universe news. It serves translated articles, search,
year/month archives, RSS, a sitemap, and a read-only JSON API.

- Astro 7 with `@astrojs/node` (standalone), Tailwind CSS 4, and strict TypeScript ESM.
- CloudBase PostgreSQL stores articles, revisions and glossary entries; CloudBase PG storage
  (`galnet-images`) stores banners.
- `galnet-web` is an HTTP cloud function (Nodejs24.11) hosting the Astro server on port 9000.
  `galnet-pipeline` is an Event cloud function with a timer trigger; it runs the update pipeline
  every three hours and translates at most two queued articles per invocation.
- All database access goes through the CloudBase gateway's `exec-pgsql` endpoint using the
  environment API Key (server-only, role `cloudbase_postgres`). See `src/lib/pg.ts`.
- The external `../GalNet-crawl` repository is used for the initial archive export. The live
  pipeline consumes Frontier's RSS and article pages directly; it does not call that repository.
- This is a single-package repository, not a monorepo.

## Environment and setup

Use Node 26 for development (the functions run on Nodejs24.11). Native TypeScript type stripping and
`node:sqlite` are required by scripts.

```sh
pnpm install --frozen-lockfile
cp .env.example .env.cloudbase
```

`CLOUDBASE_ENV_ID` and `CLOUDBASE_API_KEY` are required. The key is a server-only secret; never
commit it, print it, or expose it to browser code. `TRANSLATE_MODEL` defaults to `hy4-flash`;
`CLOUDBASE_AI_URL` optionally overrides the chat-completions endpoint. Never commit `.env*`.

There is no local database any more: development reads the remote CloudBase PostgreSQL through the
same gateway. Seed the database with the import scripts against the CloudBase environment.

## Commands

| Command                           | Purpose                                               |
| --------------------------------- | ----------------------------------------------------- |
| `pnpm dev`                        | Start the Astro development server                    |
| `pnpm build`                      | Build the Astro server                                |
| `pnpm build:cloudbase`            | Build `cloudbase-dist/galnet-web` + `galnet-pipeline` |
| `pnpm typecheck`                  | Run `astro check`                                     |
| `pnpm test`                       | Run the offline gate and segmentation tests           |
| `pnpm exec oxlint .`              | Lint                                                  |
| `pnpm exec oxfmt --check .`       | Check formatting                                      |
| `pnpm exec oxfmt --write <files>` | Format changed files                                  |
| `pnpm import`                     | Export the local D1 snapshot to JSONL (one-off)       |
| `pnpm import:apply`               | Load the JSONL into CloudBase PostgreSQL              |
| `pnpm images`                     | Upload banners to PG storage                          |

`pnpm build` writes Astro output to `dist/`. `pnpm build:cloudbase` packages the function
directories under `cloudbase-dist/` (gitignored); copy them to the machine running CloudBase
deployment. The development server provides Astro's normal hot reload.

There is no checked-in CI workflow. Run type checking, linting, formatting checks, and relevant
tests before considering a change complete. Run a production build for changes affecting routing,
the adapter, or CloudBase packaging.

## Testing

Tests are standalone Node scripts with inline fixtures, not a framework-based suite. There is no
coverage threshold.

- `scripts/test-gates.ts` checks the script/numbers/designations translation gates.
- `scripts/test-segment.ts` checks query segmentation and tsquery/LIKE generation.
- Neither suite needs CloudBase credentials or network access.

Queue/search integration checks require the CloudBase environment. Use a throwaway row id and delete
it afterwards; never publish a test article under a real slug.

## Architecture and data invariants

- `astro.config.mjs` is the source of truth for the Astro adapter and `security.allowedDomains`. The
  allowed-domain list is required so `Astro.url.origin` (canonical, RSS, sitemap, robots, image
  URLs, API links) reflects the gateway/custom host instead of `localhost:9000`.
- Astro uses `output: "static"`, which prerenders by default. Data-dependent routes explicitly
  export `prerender = false` and read PostgreSQL at request time. `/about` and `/api` are dynamic
  Markdown pages.
- Only articles with `status = 'published'` are public. Keep that predicate in every site and API
  query; do not create an API-specific visibility rule.
- `articles.content_zh` and `content_en` are plain text with blank-line paragraph separators, not
  Markdown or HTML. `published` is an in-universe `YYYY-MM-DD` date; operational timestamps are real
  ISO UTC values. Never compare in-universe dates with the wall clock.
- Image keys are SHA-256 hashes of image bytes and are immutable. Banners are uploaded only after a
  translation succeeds. Keys live in bucket `galnet-images`; `/img/<key>` validates the 64-hex key
  and redirects (308, immutable cache) to the bucket's public URL.
- Published article pages use long-lived shared caching and assume published content does not
  change. A revision requires corresponding cache invalidation; do not silently republish different
  content under the same URL.
- PostgreSQL columns are snake_case; camelCase projections must be double-quoted SQL aliases
  (`AS "titleZh"`), because unquoted aliases fold to lowercase.
- PostgreSQL `LIKE` uses backslash as the escape character by default; do not add an explicit
  `ESCAPE` clause. `exec-pgsql` accepts one SQL statement per call; use `RETURNING` for row counts
  and avoid multi-statement transactions.

## Search constraints

Chinese search uses `pg_bigm` GIN indexes over `ILIKE` substring predicates. English search uses a
stored generated `search_en` tsvector with prefix `to_tsquery`.

- `src/lib/segment.ts` owns segmentation and query generation. Preserve Latin runs and protected
  designations; a Han run is one term; a Latin run may contain spaces.
- Chinese results AND every term, each term matching the title or the body. A single Han character
  is a valid term (no special fallback path).
- Generate snippets from the original `content_zh` or `content_en`, never from an index.
- Queries containing no Han characters take the English path; the two languages are not searched in
  parallel or merged.
- English tsquery terms are prefix terms (`word:*`), ANDed; the expression is built only from
  `[a-z0-9]`, `:*` and `&`.
- The generated `search_en` column updates automatically with the row; no separate FTS writes or
  index maintenance exist.

## Translation pipeline constraints

- Use CloudBase AI's managed `cloudbase` group (OpenAI-compatible chat completions) with model
  `hy4-flash`, JSON output, and non-streaming responses. Set `reasoning_effort: "none"` (and
  `enable_thinking: false` for compatibility) so the thinking model does not spend its output budget
  on reasoning. Do not enable streaming.
- Keep the per-invocation translation bound at two articles. The function timeout is 900 seconds;
  draining a large backlog in one invocation is unsafe.
- Reclaim `translating` rows older than one hour so terminated invocations do not strand articles.
- The blocking quality gates are `script`, `numbers`, and `designations`. Do not weaken them to make
  a translation pass.
- Put spaces between Chinese and Latin letters or digits. Preserve galaxy designations character for
  character; prefer semantic translations for proper nouns and retain source names in parentheses
  where the translation rules require it. Preserve paragraph breaks, numbers, dates, and quantities.

## Code and content conventions

- Use explicit `.ts`, `.astro`, or other real file extensions in relative imports. Prefer named
  exports for library modules; use default exports for Astro layouts/pages.
- Keep TypeScript strict. Define types near their consumers and map snake_case SQL columns to
  camelCase application fields.
- Follow existing Oxlint/Oxfmt configuration. Format only files you change rather than reformatting
  the whole repository.
- Preserve useful comments explaining non-obvious constraints, prior failures, and deliberate
  trade-offs. Do not add comments that merely restate the code.
- Treat upstream article text and images as untrusted external content. Preserve escaping in
  rendered HTML and annotation attributes; offsets into raw text must be calculated before escaping.
- Astro HTML comments (`<!-- -->`) are emitted to the browser. Use Astro/JSX comments
  (`{/* ... */}`) for template notes that should stay in the source only.
- Keep `README.md` and `README.zh.md` synchronized when changing documentation shared by both
  languages.

## Deployment and operations

- CloudBase environment: `env-d8g0t4rpncbc03f9f` (alias `galnet-cn`, `ap-shanghai`). The API Key is
  injected as function environment variables (`CLOUDBASE_API_KEY`, `CLOUDBASE_ENV_ID`). Rotate it
  with `manageAppAuth` if ever exposed.
- `galnet-web`: HTTP function, runtime Nodejs24.11, memory 512 MB, timeout 60 s, `scf_bootstrap`
  runs `/var/lang/node24/bin/node dist/server/entry.mjs` with `HOST=0.0.0.0 PORT=9000`. Deploy by
  packing `cloudbase-dist/galnet-web` (dist + package.json + scf_bootstrap).
- Gateway routes on the environment's HTTPSERVICE domain: `/` and `/api` → `WEB_SCF galnet-web`,
  with `enablePathTransmission: true`, auth off. `/api` carries a per-client 1 QPS policy
  (`ClientIP`). Unknown API routes hit the same policy; a 429 from the gateway has the shape
  `{ "code": "EXCEED_RATELIMIT", "message": ... }` and no `Retry-After` header.
- `galnet-pipeline`: Event function, runtime Nodejs24.11, timeout 900 s, handler `index.main`; timer
  trigger `0 0 */3 * * * *` (seven fields: second minute hour day month weekday year). Inactive
  until the Cloudflare Worker's cron is disabled at cutover; only one pipeline may run.
- Database schema lives in `cloudbase/migrations/` and is applied with `managePgDatabase`
  (`applyMigration`). RLS is enabled and `anon`/`authenticated` are revoked from the public tables;
  API roles must not read articles directly.
- PG storage bucket `galnet-images` is public-read via an RLS policy on `storage.objects`; objects
  are content-addressed WebP and anonymous GET works on the storage domain.
- Backup domain `galnet.enita.cn` stays on Cloudflare as a frozen snapshot. Do not sync, proxy, or
  redeploy it; at cutover disable the Cloudflare Worker cron only and keep Worker/D1/R2.
- A fresh deployment needs the CloudBase environment, the two migrations, the imported archive, the
  uploaded banners, both functions, the gateway routes and the pipeline timer trigger.
- Observe pipeline runs in the function logs. A `GAP` report means the 20-item RSS window no longer
  reaches the newest stored article. Archive backfill is not implemented; do not claim it recovers
  automatically.
