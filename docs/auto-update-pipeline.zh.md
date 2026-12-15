# 自动更新管线

GalNet 中文档案的每日更新。定时器触发 → 读 RSS 发现新文章 → 抓取网页 → 翻译 → 写 PostgreSQL + 云存储。

代码在 `src/lib/pipeline/`，入口是 `cloudfunctions/galnet-pipeline/index.ts`（Event 云函数，脚本为 `cloudbase-dist/galnet-pipeline/index.js`）。

## 为什么是这一套

**RSS 只用来判断"有没有新文章"。** 它不提供图片——没有 `<enclosure>`、`<media:*>`、`<image>`，任何形式都没有。横幅只在文章页的 DOM 里。RSS 的 `<description>` 虽然有全文，但它是整段 `\r\n` 分隔的 blob，不是网页的 `<p>` 结构，拿它入库存会和已有 3,490 篇的正文格式对不上。

**RSS 的 `pubDate` 是游戏内年份**（`Sat, 10 Dec 3312`），不是真实时间。它只能和库里的 `published` 比，不能和墙上时钟比。

**横幅 URL 不用爬列表页。** 文章页 masthead 给的是 3840px 版本，列表页是同一张图的 1280px 版本。两个 URL 都是 base64 的 JSON 描述符 `{bucket, key, edits:{resize:{width}}}`，所以列表尺寸的 URL 就是把其中一个数字改掉——已对线上 3312 年列表页做过逐字节验证。这样管线永远不必加载 3 MB 的分页列表。

**队列就是表里的 `status` 字段。** 没有单独的队列服务。Frontier 三四天发一条，整个队列就是"status = pending 的行"，一次条件 UPDATE 认领并加一次状态写回。

**一次最多翻译两篇。** 云函数有 wall-clock 上限，一篇长文的模型调用要几十秒。想在一次调用里排空任意长度的积压，会在中途被杀，而被杀的文章会被回收再重试——无限循环。

**`translating` 超过一小时自动回收。** 否则中途死掉的那一行就永远不会再被处理，站照常工作，只有档案慢慢落后——最难发现的那种故障。

## 三个 gate，不是八个

归档管线有 7 个阻断 gate 加 2 个 advisory。这里只留 3 个：`script`、`numbers`、`designations`。

去掉的是 `structure`、`title`、`stray`——它们判断的是**形式**。一篇文章无人预警地到来时，没有编辑去看这个失败；一个误触的结构 gate 不是保护质量，而是静悄悄地丢掉一篇正确的文章，而管线没有足够长的重试预算去补救它。

留下来的是三个"错了也看不出来、但对错只由原文决定"的检查。

## 翻译

CloudBase AI 内置 `cloudbase` 分组，模型 `hy4-flash`，非流式，JSON 输出，一次一篇，最多三稿，失败带 gate 提示重试。该模型同时是存档里 3,415 篇文章的译者，文风与旧稿保持一致。调用带 `reasoning_effort: "none"`，避免思考过程占用输出预算；不消耗额外模型平台账号。

**不要改成流式。** 这套代码读完整响应——保持这样。

## 部署

```bash
# 一次性（数据库结构 + 数据）
# 通过 CloudBase 控制台/CLI 应用 cloudbase/migrations/*.sql
node --env-file=.env.cloudbase scripts/import-pg.ts --out cloudbase-import/pg-import.jsonl
node --env-file=.env.cloudbase scripts/apply-pg-import.ts
node --env-file=.env.cloudbase scripts/images-cloudbase.ts

# 构建
pnpm build:cloudbase      # cloudbase-dist/galnet-web + cloudbase-dist/galnet-pipeline
```

用 CloudBase CLI 或 MCP 把两个目录部署为云函数：`galnet-web` 为 HTTP 函数（Nodejs24.11，端口 9000），`galnet-pipeline` 为 Event 函数（Nodejs24.11，`index.main`，超时 900 秒）。两者都需要环境变量 `CLOUDBASE_ENV_ID`、`CLOUDBASE_API_KEY`（服务端密钥，不进代码）。网关把 `/` 和 `/api` 透传给 `galnet-web`（`/api` 每客户端 1 QPS），`galnet-pipeline` 加七段 cron 触发器 `0 0 */3 * * * *`。

`/api` 的限速由网关执行，超限返回 `{"code":"EXCEED_RATELIMIT"}`；应用内不再有 localStorage/绑定限速器。

## 观测

云函数日志（`queryFunctions(listFunctionLogs)` / CLS）每次 pass 输出一行摘要。`GAP` 那一行说明 RSS 的 20 条窗口已经装不下停机期间发布的文章了——RSS 只保留约两个半月，超过这个窗口就要走归档回填。

## 已知缺口

**归档回填没实现。** 如果管线停超过两个半月，RSS 里最旧的一条会新于库里最新的一条，中间的文章就看不见了。管线会检出这种情况并打 `GAP` 警告，但恢复它们需要遍历分页归档——尚未移植。

**frontier 改版会静默失败。** 正文选择器是 `div.v-news-galnet-article__body`，横幅是 `div.v-news-galnet-article__masthead img`。任一失效时文章会被记为 `rejected` 并保留 `last_error`，不会写进站。这是有意选的方向——宁可少一篇，不要一篇错格式的。
