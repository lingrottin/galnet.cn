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
  once a day and translates at most two queued articles per invocation. Frontier publishes every
  three or four days, so a daily pass loses nothing.
- All database access goes through the CloudBase gateway's `exec-pgsql` endpoint using the
  environment API Key (server-only, role `cloudbase_postgres`). See `src/lib/pg.ts`.
- `src/lib/store.ts` chooses the backend and caches the reads. In production it is the cloud
  PostgreSQL; in development it is a local SQLite file, so the dev loop never touches the billed
  instance. `src/lib/db.ts` holds the interface both implement.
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

## The two backends

The site runs one set of queries against two engines, chosen by `src/lib/store.ts`:

| Backend                | When        | How it is reached                    |
| ---------------------- | ----------- | ------------------------------------ |
| CloudBase PostgreSQL   | production  | the gateway's `exec-pgsql` over HTTP |
| SQLite (`node:sqlite`) | development | a local file, `data/galnet.sqlite`   |

`pnpm dev` sets `GALNET_DB=sqlite` explicitly, so a stray `.env.cloudbase` cannot make a dev server
read the billed instance. `pnpm dev:cloudbase` does the opposite.

The local file is a copy of the cloud archive, not a separate format:

```sh
pnpm seed           # copy the cloud database into data/galnet.sqlite
pnpm sitemap:local  # write the sitemap's data file from the local copy
```

`pnpm seed` reads the cloud database, so the local copy includes any edit made in the console.

The dialect differences are translated in `src/lib/sqlite.ts`: `$1` placeholders, `ILIKE`, `::int`
casts, `ANY($1)`, `json_agg` and `json_build_object`. `scripts/test-sqlite-dialect.ts` checks that
translation directly, against an in-memory database.

Chinese search differs between the backends, because `pg_bigm` has no SQLite equivalent. On
PostgreSQL it is `ILIKE` over GIN indexes; on SQLite it is the D1-era FTS5 bigram index. English
search is a tsvector on PostgreSQL and an FTS5 index on SQLite. `src/lib/search.ts` asks the backend
which query to run.

## Commands

| Command                           | Purpose                                               |
| --------------------------------- | ----------------------------------------------------- |
| `pnpm dev`                        | Start the dev server, reading the local SQLite        |
| `pnpm dev:cloudbase`              | Start the dev server, reading the cloud database      |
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
| `pnpm images --verify`            | Check the banners' cache headers                      |
| `pnpm seed`                       | Copy the cloud database into the local SQLite         |
| `pnpm sitemap`                    | Regenerate and upload the sitemap's data file         |
| `pnpm sitemap:local`              | Write the sitemap's data file from the local copy     |
| `pnpm verify:queries`             | Run the site's queries against the cloud database     |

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
- `scripts/test-sqlite-dialect.ts` checks the SQLite dialect translation.
- `scripts/test-cache-headers.ts` checks the cache headers sent on storage uploads.
- None of the four needs CloudBase credentials or network access.

Queue/search integration checks require the CloudBase environment. Use a throwaway row id and delete
it afterwards; never publish a test article under a real slug.

## What the database costs

The CloudBase PostgreSQL instance bills by **active window**, not by query.

A five-minute window in which the database is touched at all costs a fixed 0.5 CU (150 核秒),
whether that window saw one statement or five hundred. A window with no access costs nothing. At 342
points per 核·小时, one active window is about **14.25 points**.

Measured on 2026-12-16: the instance served 926 gateway statements and about 250 page requests, and
was billed for 17 windows — 2,552 核秒, 242 points. The statements were nearly free; the _windows_
were the cost.

This has three consequences that are easy to get wrong:

- **Merging statements does not reduce the bill.** Three statements in one page view share one
  window, so collapsing them into one saves latency, not credits. Merging was still done — the home
  page's three reads are now one CTE — but for consistency, not for cost.
- **What reduces the bill is touching the database less often**, and ideally not at all. Hence the
  read cache in `src/lib/store.ts`, the sitemap served from storage, and the local SQLite for
  development.
- **A burst is one window, but a spread-out day is many.** Twenty page views in one minute cost one
  window; the same twenty spread over an hour cost twelve.

The reads that are cached are the ones whose data changes only when the pipeline publishes — the
recent list, the month index, the counters, the glossary. The cache lifetime is 30 seconds, which is
long enough to collapse a burst and short enough that a new article appears promptly. The pipeline
calls `invalidateCaches()` after publishing.

**The sitemap does not read the database at all.** It is generated when the pipeline publishes,
written to the `galnet-sitemap` bucket, and served from there. A crawler walking the site must not
be able to make the database active.

**The pipeline runs once a day, not every three hours.** Frontier publishes every three or four
days, so a daily pass costs one window instead of eight.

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
- **Every storage upload must send a `Cache-Control` header.** CloudBase stores objects as
  `no-cache` unless the upload says otherwise, and the metadata cannot be changed afterwards — the
  storage gateway serves the metadata it cached from the object store, so a database `UPDATE` on
  `storage.objects` does not reach the edge. A `no-cache` object is re-downloaded in full on every
  view: a conditional request comes back 200 with the whole body, not 304. Use
  `storageUploadHeaders()` in `src/lib/config.ts`; it is the single place the header is built, so a
  new upload path cannot forget it. `scripts/test-cache-headers.ts` checks it.
- Banners get `public, max-age=31536000, immutable` — the key is the SHA-256 of the bytes, so the
  content behind a name can never change. The sitemap's data file gets `public, max-age=300`,
  because it is rewritten on every publish.
- Objects uploaded before this header existed are stored as `no-cache` and have to be re-uploaded;
  `pnpm images --verify` reports how many still carry the wrong header.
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
  trigger `0 30 4 * * * *` (seven fields: second minute hour day month weekday year) — once a day at
  04:30. Inactive until the Cloudflare Worker's cron is disabled at cutover; only one pipeline may
  run. The trigger does not exist yet in the environment; create it at deployment.
- Database schema lives in `cloudbase/migrations/` and is applied with `managePgDatabase`
  (`applyMigration`). RLS is enabled and `anon`/`authenticated` are revoked from the public tables;
  API roles must not read articles directly.
- PG storage bucket `galnet-images` is public-read via an RLS policy on `storage.objects`; objects
  are content-addressed WebP and anonymous GET works on the storage domain.
- PG storage bucket `galnet-sitemap` holds the generated sitemap's data file. Same policy. The
  bucket comes from a migration, not an API call — the storage API has no bucket-creation endpoint.
- Backup domain `galnet.enita.cn` stays on Cloudflare as a frozen snapshot. Do not sync, proxy, or
  redeploy it; at cutover disable the Cloudflare Worker cron only and keep Worker/D1/R2.
- A fresh deployment needs the CloudBase environment, the migrations, the imported archive, the
  uploaded banners, both functions, the gateway routes and the pipeline timer trigger. After the
  first deployment, run `pnpm sitemap` once so the sitemap file exists.
- Observe pipeline runs in the function logs. A `GAP` report means the 20-item RSS window no longer
  reaches the newest stored article. Archive backfill is not implemented; do not claim it recovers
  automatically.
