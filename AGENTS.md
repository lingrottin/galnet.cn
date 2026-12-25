# AGENTS.md

## Project overview

`galnet-cn` is the Astro frontend and CloudBase service for [GalNet.cn](https://galnet.cn), a
Chinese archive of Elite Dangerous in-universe news. It serves translated articles, search,
year/month archives, RSS, a sitemap, and a read-only JSON API.

- Astro 7 with `@astrojs/node` (standalone), Tailwind CSS 4, and strict TypeScript ESM.
- CloudBase PostgreSQL stores articles, revisions, and the four-table glossary; CloudBase PG storage
  holds the banners (`galnet-images`) and the generated sitemap (`galnet-sitemap`).
- `galnet-web` is an HTTP cloud function (Nodejs24.11) hosting the Astro server on port 9000.
  `galnet-pipeline` is an Event cloud function with a timer trigger; it runs the update pipeline
  once a day and translates at most two queued articles per invocation. Frontier publishes every
  three or four days, so a daily pass loses nothing.
- All database access goes through the CloudBase gateway's `exec-pgsql` endpoint using the
  environment API Key (server-only, role `cloudbase_postgres`). See `src/lib/pg.ts`.
- `src/lib/store.ts` chooses the backend and caches the reads. In production it is the cloud
  PostgreSQL; in development it is a local SQLite file, so the dev loop never touches the billed
  instance. `src/lib/db.ts` holds the interface both implement.
- The source is two trees. `src/` is the Astro app: pages, layouts, and the site-side libraries under
  `src/lib/`. `lib/` holds the code the app and the pipeline share, and the pipeline itself —
  `lib/pipeline/`, `lib/glossary-manifest.ts`, `lib/glossary-populate.ts` and `lib/text.ts`. The
  pipeline is bundled on its own into `galnet-pipeline`.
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

The site's public identity lives in `src/lib/site.ts`. `icpLicense` is the MIIT filing number the
footer shows below the clock, rendered as a link to `icpLicenseUrl` (the MIIT query site, since a
filing is meant to be checkable). `policeLicense` is the separate public-security filing number,
shown with the police badge in front of it and linked to `policeLicenseUrl` (the MPS query site).
All of them are committed configuration, not secrets and not template literals: an empty number
omits its line, and the built pages bake the values in, so changing them needs a rebuild and a
redeploy.

`policeBadgeSrc` points at the badge image, which the MPS issues as a small PNG when the
public-security filing is approved — it is not drawn in this repository. Put the issued PNG in
`public/` and keep the path in sync. Do not substitute a look-alike: the police emblem is
regulated.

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
| `pnpm preview`                    | Serve the built output locally                        |
| `pnpm build:cloudbase`            | Build `cloudbase-dist/galnet-web` + `galnet-pipeline` |
| `pnpm typecheck`                  | Run `astro check`                                     |
| `pnpm test`                       | Run the six offline test scripts                      |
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
| `pnpm translate:local`            | Re-translate the archive from the local SQLite        |
| `pnpm translate:apply:local`      | Apply the harness output to the local SQLite          |
| `pnpm translate:apply`            | Apply the harness output to CloudBase PostgreSQL      |
| `pnpm glossary:build`             | Legacy table → `glossary/*.json` manifest (one-off)   |
| `pnpm glossary:describe`          | Model-written glossary descriptions                   |
| `pnpm glossary:review`            | Render `glossary/review.html` for a human to read     |
| `pnpm glossary:validate`          | Validate the glossary manifest                        |
| `pnpm glossary:space`             | Apply the Han/Latin spacing rule to model output      |
| `pnpm glossary:apply:local`       | Manifest → local SQLite                               |
| `pnpm glossary:apply`             | Manifest → CloudBase PostgreSQL                       |

`pnpm build` writes Astro output to `dist/`. `pnpm build:cloudbase` packages the function
directories under `cloudbase-dist/` (gitignored); copy them to the machine running CloudBase
deployment. The development server provides Astro's normal hot reload. The upload step itself is
described under Deployment and operations.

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
- `scripts/test-text.ts` checks the Han/Latin spacing helpers in `lib/text.ts`.
- `scripts/test-glossary.ts` checks the glossary manifest and its conversion into table rows.
- None of the six needs CloudBase credentials or network access.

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

## Glossary

The glossary is four tables, not one. The old single `glossary` table could not express two things the
archive needs: one Chinese rendering shared by several concepts (FSS = 联邦安全局 / 全光谱扫描), and
one concept with several English forms (Thargoid / Thargoids). The migration
`cloudbase/migrations/20261222110000_glossary_four_tables.sql` creates the new tables and leaves the
old one in place for rollback; the application reads only the new tables.

| Table                          | Holds                                                             |
| ------------------------------ | ----------------------------------------------------------------- |
| `glossary_concepts`            | one row per term: id, category, Chinese description, Fandom URL    |
| `glossary_reader_entries`      | the Chinese form a reader sees, and the English display name       |
| `glossary_translation_entries` | one English source form → Chinese rendering, with a matching rule  |
| `glossary_abbreviations`       | one abbreviation → one possible expansion                          |

`glossary/concepts.json` and `glossary/abbreviations.json` are the source of truth; the database is a
copy of them. `scripts/glossary-build.ts` generates the manifest once from the legacy table in
`data/galnet.sqlite`; after that the manifest is edited by hand. Descriptions live in
`glossary/descriptions.json` and the builder injects them. `lib/glossary-populate.ts` turns the
manifest into the four row sets, and is shared by `scripts/seed-local.ts` and
`scripts/glossary-apply.ts` so the local SQLite and the cloud database cannot drift apart.

`lib/glossary-manifest.ts` loads and checks the files. It is imported by scripts only, never by a
page: the site reads the tables, so a running server must not depend on the manifest being present in
the deployed bundle.

All four tables have RLS enabled and `anon`/`authenticated` revoked, like the article tables.

`glossary/` is gitignored: the manifest is generated and then edited locally, and the descriptions are
a working file, so nothing under it is committed. The pipeline loads the glossary from the four tables
on every invocation, which means a `glossary:apply` is what makes a manifest edit reach translations.

## Translation pipeline constraints

- Use CloudBase AI's managed `cloudbase` group (OpenAI-compatible chat completions) with model
  `hy4-flash`, JSON output, and non-streaming responses. Set `reasoning_effort: "none"` (and
  `enable_thinking: false` for compatibility) so the thinking model does not spend its output budget
  on reasoning. Do not enable streaming.
- Keep the per-invocation translation bound at two articles. The function timeout is 900 seconds;
  draining a large backlog in one invocation is unsafe.
- Reclaim `translating` rows older than one hour so terminated invocations do not strand articles.
- Two gate sets live in `lib/pipeline/gates.ts`, because the two runs have different failure costs.
  `PIPELINE_GATES` is what the live pipeline runs — `script`, `numbers`, `designations` — chosen
  because a wrong answer there is invisible in fluent Chinese and knowable from the source alone. A
  single article arrives unannounced with no reviewer, so a structural false positive would silently
  drop a correct article. `ARCHIVE_GATES` is the full set the local harness runs: eight blocking
  checks plus two advisory ones. Advisory gates are recorded and never fail an article. Do not weaken
  a blocking gate to make a translation pass.
- The glossary is read from `glossary_translation_entries` and `glossary_abbreviations`, longest
  source form first. The core terms go into the system prompt; the per-article terms and the
  abbreviations go into the user message.
- Put spaces between Chinese and Latin letters or digits. Preserve galaxy designations character for
  character; prefer semantic translations for proper nouns and retain source names in parentheses
  where the translation rules require it. Preserve paragraph breaks, numbers, dates, and quantities.

## Local re-translation harness

`translate/run-local.ts` re-translates the whole archive from the local SQLite. It forces
`GALNET_DB=sqlite` and never reads the cloud database. The prompt is `translate/system-prompt.md`,
written by hand, plus a glossary block built from the manifest; the user message carries the batch
glossary, the abbreviation candidates, the articles, and the required JSON shape.

```sh
pnpm translate:local -- --dry-run   # dump the first batch's prompt, write nothing
pnpm translate:local
```

Output goes to `translation-out/` (gitignored): one accepted file per month, `rejects.json` with the
full rejected drafts, `failures.json` for articles that exhausted their retries, and the dry-run
prompt dump. The harness writes no database. `pnpm translate:apply:local` and
`pnpm translate:apply` load the output into the local SQLite and CloudBase PostgreSQL respectively.
The default endpoint is CloudBase AI; `--base-url`, `--api-key-env` and `--model` point it at another
OpenAI-compatible endpoint.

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
  runs `/var/lang/node24/bin/node dist/server/entry.mjs` with `HOST=0.0.0.0 PORT=9000`. The function
  directory is `cloudbase-dist/galnet-web` (dist + package.json + scf_bootstrap).
- Deploying a site change: run `pnpm build:cloudbase` where the source is, copy
  `cloudbase-dist/galnet-web` to the machine holding the CloudBase credentials, and update the
  function's code from the directory that contains `galnet-web/` (`manageFunctions`,
  `updateFunctionCode`, `functionRootPath`). The gateway serves `$LATEST` as soon as the code lands;
  there is no separate publish step. The built pages bake in `src/lib/site.ts`, so a change to the
  filing number or any other site identity needs a rebuild *and* a redeploy — editing the source
  alone changes nothing on the live site.
- Gateway routes on the custom domain `galnet.cn` (HTTPSERVICE, DIRECT): `/` and `/api` both go to
  `WEB_SCF galnet-web` with auth off and `enableSafeDomain` on. `/` has `enablePathTransmission:
  false`; `/api` has it `true`. `/api` carries a per-client **5** QPS policy (`ClientIP`); `/` has
  none. Unknown API routes hit the same policy; a gateway 429 has the shape
  `{ "code": "EXCEED_RATELIMIT", "message": ... }` and no `Retry-After` header. The environment's
  default `*.ap-shanghai.app.tcloudbase.com` HTTPSERVICE routes are disabled, so only the custom
  domain serves the site.
- `galnet-pipeline`: Event function, runtime Nodejs24.11, memory 512 MB, timeout 900 s, handler
  `index.main`. The timer trigger `daily-pipeline` exists in the environment with cron
  `0 30 4 * * * *` (seven fields: second minute hour day month weekday year) — once a day at 04:30.
  Only one pipeline may run, so do not add a second trigger; at cutover disable the Cloudflare
  Worker's cron rather than creating another one here.
- Database schema lives in `cloudbase/migrations/` and is applied with `managePgDatabase`
  (`applyMigration`). RLS is enabled and `anon`/`authenticated` are revoked from the public tables;
  API roles must not read articles directly. The four migrations are the initial content tables, the
  `galnet-images` bucket, the `galnet-sitemap` bucket, and the four-table glossary.
- PG storage bucket `galnet-images` is public-read via an RLS policy on `storage.objects`; objects
  are content-addressed WebP and anonymous GET works on the storage domain.
- PG storage bucket `galnet-sitemap` holds the generated sitemap's data file. Same policy. The
  bucket comes from a migration, not an API call — the storage API has no bucket-creation endpoint.
- Backup domain `galnet.enita.cn` stays on Cloudflare as a frozen snapshot. Do not sync, proxy, or
  redeploy it; at cutover disable the Cloudflare Worker cron only and keep Worker/D1/R2.
- A fresh deployment needs the CloudBase environment, the migrations, the imported archive, the
  uploaded banners, both functions, the gateway routes and the `daily-pipeline` timer trigger (create
  the trigger only on a fresh environment). After the first deployment, run `pnpm sitemap` once so the
  sitemap file exists.
- Observe pipeline runs in the function logs. A `GAP` report means the 20-item RSS window no longer
  reaches the newest stored article. Archive backfill is not implemented; do not claim it recovers
  automatically.
