# galnet.cn

Elite Dangerous 的 GalNet 新闻中文档案。约 3,490 篇，跨游戏内 3301–3312 年。

Astro + Cloudflare Workers，数据在 D1，横幅图在 R2。文章由自动管线持续追加入库，见 [README-pipeline.md](README-pipeline.md)。

## 结构

```
src/lib/          读取层：articles、search、segment、glossary、annotate
src/lib/pipeline/ 自动更新管线：feed、crawl、translate、gates、db
src/lib/api/      公开 JSON API：query、ratelimit、http
src/pages/        首页、归档、文章页、搜索、关于、API 文档、/img
src/pages/        rss.xml、sitemap.xml、api/articles
src/worker.ts     Worker 入口（adapter 的 fetch + 自己的 scheduled）
migrations/       D1 schema
scripts/          导入、上传图片、测试
```

## 页面

| 路径 | 内容 |
| --- | --- |
| `/` | 最新 10 篇 |
| `/archive` | 按年月 |
| `/archive/:year/:month` | 单月文章 |
| `/article/:id` | 文章页，中英切换 |
| `/search` | 全文搜索（`noindex`） |
| `/about` | 关于，Markdown |
| `/api` | API 文档，Markdown |
| `/rss.xml` | RSS，最新 20 篇 |
| `/sitemap.xml` | 站点地图，含图片 |
| `/api/articles` | JSON API |

`about.md` 和 `api.md` 是 Markdown，用 `src/layouts/Prose.astro`。改文案直接编辑这两个文件即可。

## 数据流

```
RSS feed ──发现新 URL──> articles(status=pending)
                              │
     cron 每 3 小时 ──────────┤
                              ▼
                       抓文章页 DOM（正文 + 横幅）
                              │
                     qwen3.8-flash 翻译 + 3 个 gate
                              │
              ┌───────────────┴───────────────┐
          通过                              失败
              │                               │
     R2 存图 + status=published        status=rejected（留 last_error）
```

## 中文搜索

SQLite 的内置 tokenizer 对中文都不够用：`unicode61` 把汉字串当一个 token（「龙洞」匹配不到「龙洞岩场」），`trigram` 对两字查询一律返回 0。两者都不报错，只是返回太少。

所以入库前自己切：相邻汉字两两成词（bigram），拉丁串整体保留。bigram 不需要词典，永远不会漏掉未见过的专名——这个档案里大多是地名，这点很重要。

代价是索引形式不可读，所以正文存两份：一份给人看（`content_zh`），一份给搜索用（`articles_fts.body_seg`）。摘要从前者生成。

实测（3,416 篇，与子串 oracle 的精确匹配率）：

| tokenizer | 命中 |
|---|---|
| unicode61 | 1/15 |
| trigram | 5/15 |
| Intl.Segmenter | 14/15 |
| **bigram** | **19/19** |

单字查询无法用 bigram 表示，回落到 LIKE 全扫（2.86 ms）。

**英文走另一张索引。** 查询里没有汉字就判为英文，交给 `en_fts`——一张普通的 `unicode61` FTS5 表，只收 `title_en` 和 `content_en`。英文有空格，标准 tokenizer 就够用，不需要 bigram。查询词加前缀通配（`"thargoid"*`），所以 `Thargoid` 命中 `Thargoids`、`engineer` 命中 `Engineers`，不必维护词典。代价是 `war` 也会命中 `warship`。

中英两路不合并排序：bm25 分数按索引各自计算，跨索引不可比。分流按整条查询判断，一次搜索永远只走一条路径。

## 开发

```bash
pnpm install
pnpm db:local          # 应用 migrations 到本地 D1
pnpm images:local      # 图片进本地 R2
node scripts/import.ts --src ../GalNet-crawl --out import.sql
pnpm import:local      # import.sql 打进本地 D1
pnpm dev
```

`scripts/import.ts` 输出 SQL 而不是逐条调 D1 API：整个 3,490 行导入是一条 `wrangler d1 execute --file`，而不是 3,490 次往返。

`wrangler d1 execute --local` 在本项目里不工作：wrangler 4 只读 `wrangler.jsonc`，而绑定在 `cloudflare.config.ts` 里，它会报「Couldn't find a D1 DB with the name or binding 'galnet'」。`scripts/import-local.ts` 直接开 `.cloudflare/state/v3/d1/` 下的 sqlite 文件，避开这一点。

## 对外接口

`/api/articles` 提供中英文文章，JSON，游标分页，每分钟 60 次请求。文档在 `/api`。

限速用 Workers 的 rate-limit 绑定，按边缘节点分别计数——实际额度比 60 高一到几倍，这是有意的：它防的是有人循环抽干 3,490 篇，不是做付费配额。不用 D1 计数，因为那会让每次读取都变成一次写入。

`namespace` 只要在 Cloudflare 账户内唯一即可，取了个固定数字（`"41020"`）；用字符串会被 API 拒绝（`[10021] must have valid namespace_id`）。

## SEO

- 每页有自己的 `<meta name="description">`；文章页取正文首段
- `canonical` 与 `og:url` 用 `Astro.site`
- 文章页有 `og:image`，指向 R2 里的横幅
- `/search` 是 `noindex`
- `robots.txt` 排除 `/search?` 和 `/api/`
- sitemap 是动态路由（`src/pages/sitemap.xml.ts`），因为构建时没有 D1

## 部署

```bash
./node_modules/.bin/cf deploy
```

是 `cf`，不是 `wrangler deploy`——后者会拒绝在 `@cloudflare/vite-plugin` 项目里运行（「It looks like you've run wrangler deploy in a project that builds for the Cloudflare CLI (cf)」）。

`cf deploy` **不读 `.env`**，所以 `cloudflare.config.ts` 里 D1 id 和 `SESSION` KV id 都是写死的（都是公开标识，不是密钥）。唯一需要事先设置的 secret 是 `QWEN_API_KEY`：

```bash
wrangler secret put QWEN_API_KEY --name galnet-cn
```

`SESSION` 的 id 必须固定：adapter 会自动创建 namespace，但第二次部署会因「同名已存在」失败（`[10014]`）。

一次性初始化见 [README-pipeline.md](README-pipeline.md)。
