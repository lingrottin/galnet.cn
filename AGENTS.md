# AGENTS.md

## 这是什么

`galnet.cn` 的前端与线上服务：Elite Dangerous 的 GalNet 新闻中文档案，约 3,490 篇，游戏内 3301–3312 年。

Astro 7 + `@astrojs/cloudflare` 15，部署为 Cloudflare Worker；数据在 D1，横幅图在 R2，自动更新管线在 Worker 的 `scheduled` handler 里跑。抓取、翻译、词汇表在另一个仓库（`../GalNet-crawl`），本仓库只消费它的输出。

## 环境

- Node 26（原生 TS type stripping），pnpm 12.29.0。
- `pnpm install --frozen-lockfile`。
- 本地开发需要 `.env`（`.env.example` 里有全部键）；生产用 `wrangler secret`。
- 部署用 `cf`（`@cloudflare/vite-plugin` 时代的 CLI），**不是** `wrangler deploy` —— 后者会拒绝：「you've run wrangler deploy in a project that builds for the Cloudflare CLI」。

## 命令

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 本地 dev server |
| `pnpm build` | 只构建，不部署 |
| `pnpm typecheck` | `astro check` |
| `cf deploy`（`./node_modules/.bin/cf`） | 构建 + 部署 |
| `pnpm db:local` | 应用 `migrations/` 到本地 D1 |
| `pnpm import:local` | 把 `import.sql` 打进本地 D1 的 sqlite 文件 |
| `pnpm test` | 队列与限速的离线测试 |

`cf deploy` **不读 `.env`**。所以 `cloudflare.config.ts` 里的 D1 id 和 KV id 是写死的（都是公开标识，不是密钥），只有 `QWEN_API_KEY` 是真正的 secret。

`pnpm db:local` / `wrangler d1 execute --local` 在这个项目里不工作：wrangler 4 只认 `wrangler.jsonc`，而本项目的绑定在 `cloudflare.config.ts` 里。改用 `pnpm import:local`（`scripts/import-local.ts` 直接开 `.cloudflare/state/v3/d1/` 下的 sqlite）。

## 数据

三张表（`migrations/0001_init.sql` 起）：`articles`（可读正文）、`articles_fts`（bigram 索引，不可读）、`glossary`（252 条中英对照）。

`content_zh` 和 `articles_fts.body_seg` 存的是同一段文字的两种形式，这是设计，不是冗余——见下文「搜索」。

**只有 `status = 'published'` 的行对外可见。** 站点和公开 API 共用同一个谓词，别在 API 里另写一份。

## 搜索

SQLite 自带的 FTS5 tokenizer 对中文都不够用，且不报错：`unicode61` 把汉字串当单个 token（「龙洞」匹配不到「龙洞岩场」），`trigram` 对两字查询一律返回 0。

所以入库前自己切：相邻汉字两两成词，拉丁串整体保留（`src/lib/segment.ts` 的 `encodeIndex` / `encodeQuery`）。bigram 无需词典，不会漏未知专名。

由此产生的约束：

- 单字查询无法表示成 bigram，`needsLikeFallback` 会把它丢给 LIKE 全扫。
- `makeSnippet` 不能用 FTS5 的 `snippet()`——索引里是 bigram，会输出乱码。摘要从句 `content_zh` 现切。
- 英文走独立的 `en_fts`（0004 migration）：普通的 `unicode61` 索引，只收 `title_en` / `content_en`。路由规则是**查询里没有汉字就当英文**（`isLatinQuery`），中英不并行、不合并排序——bm25 分数跨索引不可比。
- 英文查询加前缀通配 `"word"*`，覆盖复数与变形（`Thargoid` → `Thargoids`）。不加就搜不到，这是最常见的失败。

改索引时三处写入点都要同步：`scripts/import.ts`、`src/lib/pipeline/db.ts` 的 `publish`、`src/lib/search.ts` 的 `upsertArticle`。FTS5 不能在原表上改列，只能整表重建。

## 写作约定

- 中文与拉丁字母/数字之间留空格。
- 专名优先意译；人名地名保留原文在括号里。
- 星系代号（`HIP 18843`、`Sol`）逐字符保留。
- 翻译 gate（`src/lib/pipeline/gates.ts`）只有 `script`、`numbers`、`designations` 三个阻断项；不要为了让输出通过而削弱它们。

## 模型调用

Qwen `qwen3.8-flash`（`QWEN_BASE_URL` 默认北京 endpoint），OpenAI 兼容模式。

- **必须 `enable_thinking: false`。** 默认开启思考时，一篇 40 秒 / 4,757 output token，其中九成是推理；关掉后 1.7 秒 / 113 token。这是本项目最容易踩的性能坑。
- **不要改成 `stream: true`。** Qwen 流式返回时只有第一个 chunk 带真实 `id`，合并 chunk 会把 id 覆盖成空值。
- 一次 cron 最多翻译 2 篇；Worker 有 wall-clock 上限，排空长积压会中途被杀。

## 部署前检查

1. `pnpm typecheck`。
2. `cf deploy` 之后确认 `workersDev: false` 仍在 `cloudflare.config.ts` 里——这是 `galnet.cn` 之外唯一会被公开的入口。
3. `SESSION` KV 的 id 是写死的：adapter 会自动创建，但第二次部署会因「同名已存在」（`[10014]`）失败。
4. 限速绑定的 `namespace` 只要在账户内唯一，随便一个数字即可；用字符串（`"galnet-api"`）会被 API 拒绝（`[10021] must have valid namespace_id`）。

## 提交

- 本机 gpg 签名坏（`对设备不适当的 ioctl 操作`），用 `git -c commit.gpgsign=false commit --no-gpg-sign`。
- 提交信息用中文，一句话说明改了什么。
