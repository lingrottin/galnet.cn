# 自动更新管线

GalNet 中文档案的每日更新。Cron 触发 → 读 RSS 发现新文章 → 抓取网页 → 翻译 → 写 D1 + R2。

代码在 `src/lib/pipeline/`，入口是 `src/worker.ts`（`scheduled` handler）。

## 为什么是这一套

**RSS 只用来判断"有没有新文章"。** 它不提供图片——没有 `<enclosure>`、`<media:*>`、`<image>`，任何形式都没有。横幅只在文章页的 DOM 里。RSS 的 `<description>` 虽然有全文，但它是整段 `\r\n` 分隔的 blob，不是网页的 `<p>` 结构，拿它入库存会和已有 3,416 篇的正文格式对不上。

**RSS 的 `pubDate` 是游戏内年份**（`Sat, 10 Dec 3312`），不是真实时间。它只能和库里的 `published` 比，不能和墙上时钟比。

**横幅 URL 不用爬列表页。** 文章页 masthead 给的是 3840px 版本，列表页是同一张图的 1280px 版本。两个 URL 都是 base64 的 JSON 描述符 `{bucket, key, edits:{resize:{width}}}`，所以列表尺寸的 URL 就是把其中一个数字改掉——已对线上 3312 年列表页做过逐字节验证。这样管线永远不必加载 3 MB 的分页列表。

**队列就是 D1 的 `status` 字段。** 没有 Cloudflare Queue。Frontier 三四天发一条，整个队列就是"status = pending 的行"，一次走索引的 SELECT 加一次 UPDATE。加一个 Queue 意味着多一个 binding、一个 consumer handler、一条死信路径，去调度一件比查它的 cron 还稀疏的事。

**一次最多翻译两篇。** Worker 有 wall-clock 上限，一篇长文的模型调用要几十秒。想在一次调用里排空任意长度的积压，会在中途被杀，而被杀的文章会被回收再重试——无限循环。

**`translating` 超过一小时自动回收。** 否则 Worker 中途死掉的那一行就永远不会再被处理，站照常工作，只有档案慢慢落后——最难发现的那种故障。

## 三个 gate，不是八个

归档管线有 7 个阻断 gate 加 2 个 advisory。这里只留 3 个：`script`、`numbers`、`designations`。

去掉的是 `structure`、`title`、`stray`——它们判断的是**形式**。一篇文章无人预警地到来时，没有编辑去看这个失败；一个误触的结构 gate 不是保护质量，而是静悄悄地丢掉一篇正确的文章，而管线没有足够长的重试预算去补救它。

留下来的是三个"错了也看不出来、但对错只由原文决定"的检查。

## 翻译

`qwen3.8-flash`，非流式，JSON 输出，一次一篇，最多三稿，失败带 gate 提示重试。

**不要改成流式。** Qwen 在流式返回工具调用时只有第一个 chunk 带真实 `id`，之后都是空串；任何合并 chunk 的客户端都会把 id 覆盖成空值，调用就丢了。这套代码读完整响应，不受影响——保持这样。

`reasoning_effort: "none"` 已删除。那是上一个 provider（hy4-flash）特有的，它会把输出预算全烧在推理上。

## 部署

```bash
# 一次性
wrangler d1 create galnet          # id 写进 cloudflare.config.ts
wrangler r2 bucket create galnet-images
pnpm db:remote                     # 应用 migrations
node scripts/import.ts --src ../GalNet-crawl --out import.sql
wrangler d1 execute galnet --remote --file=import.sql
pnpm images                        # 横幅图进 R2

# secret（唯一一个）
wrangler secret put QWEN_API_KEY --name galnet-cn

# 发布
./node_modules/.bin/cf deploy
```

是 `cf`，不是 `wrangler deploy`：后者拒绝在 `@cloudflare/vite-plugin` 项目里运行。`cf deploy` 不读 `.env`，所以 D1 和 `SESSION` KV 的 id 写死在 `cloudflare.config.ts` 里。`QWEN_BASE_URL` / `TRANSLATE_MODEL` 是普通变量（`bindings.text`），不是 secret——声明成 secret 会让部署因「未设置」而失败。

限速绑定的 `namespace` 只要账户内唯一，取了个固定数字（`"41020"`）；字符串会被 API 拒绝。

## 观测

```bash
wrangler tail galnet-cn
```

每次 pass 输出一行摘要。`GAP` 那一行说明 RSS 的 20 条窗口已经装不下停机期间发布的文章了——RSS 只保留约两个半月，超过这个窗口就要走归档回填。

## 已知缺口

**归档回填没实现。** 如果管线停超过两个半月，RSS 里最旧的一条会新于库里最新的一条，中间的文章就看不见了。管线会检出这种情况并打 `GAP` 警告，但恢复它们需要遍历分页归档（`?sort=asc&from=&to=`）——那是 `years_index.ts` 在做的事，尚未移植到 Worker。

**frontier 改版会静默失败。** 正文选择器是 `div.v-news-galnet-article__body`，横幅是 `div.v-news-galnet-article__masthead img`。任一失效时文章会被记为 `rejected` 并保留 `last_error`，不会写进站。这是有意选的方向——宁可少一篇，不要一篇错格式的。
