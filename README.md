# [GalNet.cn](https://galnet.cn)

[[简体中文](./README.zh.md)]

Full archive and Chinese translation for GalNet (in-game Galactic news from Elite Dangerous).

## Use it Online

`galnet.cn` is temporarily closed during the domain's ICP filing process. You can still use the
backup site:

<https://galnet.enita.cn>

## Develop it Locally

The site reads from a local SQLite file in development, so the dev loop never touches the cloud
database. `node:sqlite` is built into Node 26, so there is nothing to install.

```sh
pnpm install --frozen-lockfile
cp .env.example .env.cloudbase   # credentials, for the scripts that talk to the cloud
pnpm seed                        # copy the cloud database into data/galnet.sqlite
pnpm dev                         # http://localhost:4321
```

`pnpm seed` needs the credentials in `.env.cloudbase`; `pnpm dev` does not. If you are working from
an archive export rather than a live environment, `pnpm import:apply` fills the cloud database
first.

## Deploy it Yourself

The site runs on Tencent Cloud CloudBase: an HTTP cloud function serves the Astro site, an Event
cloud function runs the update pipeline on a timer, PostgreSQL holds the articles and glossary, and
CloudBase PG storage holds the banners. AI translation uses CloudBase AI's managed `cloudbase` group
(hy4-flash), billed to the environment's plan — no separate model API key.

You need a CloudBase environment with PostgreSQL and CloudBase AI enabled.

First, crawl GalNet news from
[official Frontier website](https://www.elitedangerous.com/news/galnet/) with
[galnet-crawler](https://github.com/lingrottin/galnet-crawler).

Then translate them (or import existing translations) to create a starting dataset for the website.

Apply the schema in [`cloudbase/migrations`](./cloudbase/migrations) through the CloudBase CLI or
console. Import the archive with:

```sh
node --env-file=.env.cloudbase scripts/import-pg.ts --out cloudbase-import/pg-import.jsonl
node --env-file=.env.cloudbase scripts/apply-pg-import.ts
node --env-file=.env.cloudbase scripts/images-cloudbase.ts
```

Build and deploy the two functions:

```sh
pnpm build:cloudbase          # cloudbase-dist/galnet-web + galnet-pipeline
```

Deploy each directory as a cloud function with the CloudBase CLI or the CloudBase MCP tools, set
`CLOUDBASE_ENV_ID` and `CLOUDBASE_API_KEY` as function environment variables, bind the gateway
routes `/` and `/api` to `galnet-web`, and add a timer trigger to `galnet-pipeline`. Then generate
the sitemap's data file once, with `pnpm sitemap`. Full steps are in [AGENTS.md](./AGENTS.md) and
[docs/auto-update-pipeline.zh.md](./docs/auto-update-pipeline.zh.md).

The pipeline runs once a day. Frontier publishes every three or four days, and the PostgreSQL
instance bills by _active window_ — a five-minute window in which the database is touched at all
costs a fixed amount whether it saw one query or five hundred — so a daily pass is enough and
several passes a day would only waste the budget.

Having an AI agent to do those is recommended.

## Copyright notice

All the English articles and corresponding banner pictures shown on the website are copyright
Frontier Developments plc., GalNet.cn only stores them for reference when reading translated texts,
meant to be read by legitimate Elite Dangerous players.

All the translated Chinese articles are copyright GalNet.cn, published under the
[Creatives Commons BY-NC-ND 4.0 International](https://creativecommons.org/licenses/by-nc-nd/4.0/)
license. If you comply with the License, you may freely share those articles under the License's
regulations.

Source code of GalNet.cn, as published in this repository
(<https://github.com/lingrottin/galnet.cn>), is published under Apache-2.0 license. **EXCEPT FOR**
the following files:

- [GalNet.cn logo](./public/logo.svg)
- [GalNet.cn logo (with seal background, stylized)](./public/logo-seal-stylized.svg)
- [GalNet.cn logo (with seal background, unstylized)](./public/logo-seal-unstylized.svg)

These files are the core brand assets and unregistered trademark of GalNet.cn. All rights are
reserved.
