# AGENTS.md

## Project overview

`galnet-cn` is the Astro frontend and Cloudflare Worker for [GalNet.cn](https://galnet.cn), a
Chinese archive of Elite Dangerous in-universe news. It serves translated articles, search,
year/month archives, RSS, a sitemap, and a read-only JSON API.

- Astro 7 with `@astrojs/cloudflare` 15, Tailwind CSS 4, and strict TypeScript ESM.
- Cloudflare D1 stores articles, revisions, glossary entries, and search indexes; R2 stores banners.
- `src/worker.ts` adds a scheduled pipeline to Astro's request handler. It runs every three hours
  and translates at most two queued articles per invocation.
- The external `../GalNet-crawl` repository is used for archive imports and image seeding. The live
  pipeline consumes Frontier's RSS and article pages directly; it does not call that repository.
- This is a single-package repository, not a monorepo.

## Environment and setup

Use Node 26 and the pnpm version pinned in `package.json` (currently 12.29.0). Native TypeScript
type stripping and `node:sqlite` are required by scripts and tests.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
```

Fill in `.env` only when running the translation pipeline locally. `QWEN_API_KEY` is required;
`QWEN_BASE_URL` and `TRANSLATE_MODEL` are optional overrides. Never commit `.env`, `.dev.vars`, or
real credentials. Production credentials are Worker secrets, not values in this file.

For a populated local database, start the dev server once to create the local D1 state, then seed it
with a generated archive snapshot:

```sh
pnpm dev
# In another terminal, when import.sql exists:
pnpm import:local
```

`import.sql` is generated and gitignored. Generate it from the external archive with `pnpm import`;
seed local banner objects with `pnpm images:local`. Both default to `../GalNet-crawl`.

Do not rely on `pnpm db:local`: Wrangler 4 does not discover this project's D1 bindings from
`cloudflare.config.ts`. `scripts/import-local.ts` exists to write directly to the local SQLite file.

## Commands

| Command                           | Purpose                                    |
| --------------------------------- | ------------------------------------------ |
| `pnpm dev`                        | Start the Astro development server         |
| `pnpm build`                      | Build without deploying                    |
| `pnpm typecheck`                  | Run `astro check`                          |
| `pnpm test`                       | Run the offline queue and rate-limit tests |
| `pnpm exec oxlint .`              | Lint                                       |
| `pnpm exec oxfmt --check .`       | Check formatting                           |
| `pnpm exec oxfmt --write <files>` | Format changed files                       |
| `pnpm exec cf deploy`             | Build and deploy the Worker                |

`pnpm build` writes Astro output to `dist/` and the deployable Worker bundle to
`.cloudflare/output/`. The development server provides Astro's normal hot reload.

There is no checked-in CI workflow. Run type checking, linting, formatting checks, and relevant
tests before considering a change complete. Run a production build for changes affecting routing,
the adapter, or Worker configuration.

## Testing

Tests are standalone Node scripts with inline fixtures, not a framework-based suite. There is no
coverage threshold.

- `scripts/test-queue.ts` uses an in-memory SQLite database to exercise enqueueing, claims,
  stale-claim recovery, publishing, rejection, and FTS synchronization.
- `scripts/test-ratelimit.ts` uses synthetic requests and a fake rate-limit binding. Run it alone
  with `node scripts/test-ratelimit.ts`.
- Neither suite needs Cloudflare credentials or network access.

Known baseline failure: `pnpm test` currently fails in the queue test's publish checks with
`no such table: en_fts`. The test applies migrations 0001–0003, but `publish()` writes the English
index introduced by 0004. Do not mistake this for a regression caused by an unrelated change; when
changing the queue or schema tests, include migration 0004 and verify both indexes.

## Architecture and data invariants

- `cloudflare.config.ts` is the source of truth for Worker bindings, cron, and the entrypoint. There
  is no `wrangler.jsonc`; do not add a competing configuration.
- Astro uses `output: "static"`, which prerenders by default. Data-dependent routes explicitly
  export `prerender = false` and read `cloudflare:workers` bindings at request time. `/about` and
  `/api` are static Markdown pages.
- Only articles with `status = 'published'` are public. Keep that predicate in every site and API
  query; do not create an API-specific visibility rule.
- `articles.content_zh` and `content_en` are plain text with blank-line paragraph separators, not
  Markdown or HTML. `published` is an in-universe `YYYY-MM-DD` date; operational timestamps are real
  ISO UTC values. Never compare in-universe dates with the wall clock.
- R2 object keys are SHA-256 hashes of image bytes and are immutable. Banners are uploaded only
  after a translation succeeds.
- Published article pages use long-lived shared caching and assume published content does not
  change. A revision requires corresponding cache invalidation; do not silently republish different
  content under the same URL.
- Keep base rows and FTS rows synchronized. Delete old FTS entries before updating the corresponding
  base row; reversing that order can corrupt FTS5.

## Search constraints

Chinese search uses application-generated bigrams, not a Chinese dictionary. SQLite's `unicode61`
treats a Han run as one token, while `trigram` cannot handle the common two-character queries.

- `src/lib/segment.ts` owns segmentation and query encoding. Preserve Latin runs and protected
  designations.
- A single-Han-character query cannot be represented as a bigram and deliberately falls back to a
  `LIKE` scan.
- Generate snippets from the original `content_zh` or `content_en`, never from segmented FTS columns
  or FTS5 `snippet()`, which would expose bigram gibberish.
- English queries use the separate `en_fts` table with `unicode61`. Queries containing no Han
  characters take the English path; the two languages are not searched in parallel or merged because
  their BM25 scores are not comparable.
- English FTS queries need prefix matching (`"word"*`) to cover plurals and inflections.
- When changing indexing, update every write path: `scripts/import.ts`, `src/lib/pipeline/db.ts`
  (`publish`), and `src/lib/search.ts` (`upsertArticle`). FTS5 schema changes require a migration
  and index rebuild, not an in-place column alteration.

## Translation pipeline constraints

- Use the Qwen OpenAI-compatible API with `enable_thinking: false`, JSON output, and non-streaming
  responses. Do not enable streaming: Qwen's later chunks can overwrite the real tool-call ID with
  an empty value.
- Keep the per-invocation translation bound at two articles. Worker wall-clock limits make draining
  a large backlog unsafe.
- Reclaim `translating` rows older than one hour so terminated invocations do not strand articles.
- The blocking quality gates are `script`, `numbers`, and `designations`. Do not weaken them to make
  a translation pass.
- Put spaces between Chinese and Latin letters or digits. Preserve galaxy designations character for
  character; prefer semantic translations for proper nouns and retain source names in parentheses
  where the translation rules require it. Preserve paragraph breaks, numbers, dates, and quantities.

## Code and content conventions

- Use explicit `.ts`, `.astro`, or other real file extensions in relative imports. Prefer named
  exports for library modules; use default exports for Astro layouts/pages and the Worker
  entrypoint.
- Keep TypeScript strict. Define types near their consumers and map snake_case SQL columns to
  camelCase application fields.
- Follow existing Oxlint/Oxfmt configuration. Format only files you change rather than reformatting
  the whole repository.
- Preserve useful comments explaining non-obvious constraints, prior failures, and deliberate
  trade-offs. Do not add comments that merely restate the code.
- Treat upstream article text and images as untrusted external content. Preserve escaping in
  rendered HTML and annotation attributes; offsets into raw text must be calculated before escaping.
- Keep `README.md` and `README.zh.md` synchronized when changing documentation shared by both
  languages.

## Deployment and operations

Deploy with the Cloudflare CLI from the installed dependency:

```sh
pnpm exec cf deploy
```

Do not use `wrangler deploy` or the current `pnpm deploy` script, which still wraps
`wrangler deploy`. This adapter is configured through `@cloudflare/vite-plugin`; Wrangler rejects
deployment in that project mode.

- `cf deploy` does not load `.env`. D1 and KV identifiers in `cloudflare.config.ts` are
  intentionally literal public identifiers; `QWEN_API_KEY` is the secret.
- Set production credentials explicitly with `wrangler secret put QWEN_API_KEY --name galnet-cn`.
  `QWEN_BASE_URL` and `TRANSLATE_MODEL` are plain variables, not secrets; do not use the outdated
  `pnpm secrets` script to convert them.
- Keep `workersDev: false`. The custom domain is the intended public entrypoint.
- Preserve the pinned `SESSION` KV namespace ID; reprovisioning an existing namespace fails. The
  rate-limit namespace is a numeric string and must remain unique within the Cloudflare account.
- A fresh deployment needs a D1 database named `galnet`, an R2 bucket named `galnet-images`,
  migrations, the initial article dataset, and banner objects. Remote provisioning, imports,
  migration commands, and deployments affect shared state and require explicit user approval.
- Observe scheduled runs with `wrangler tail galnet-cn`. A `GAP` report means the 20-item RSS window
  no longer reaches the newest stored article. Archive backfill is not implemented in the Worker; do
  not claim that the gap recovers automatically.
