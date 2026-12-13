# galnet.cn

Elite Dangerous 的 GalNet 新闻中文档案。约 3,400 篇，跨游戏内 3301–3312 年。

Astro + Cloudflare Workers，数据在 D1，横幅图在 R2。文章由自动管线持续追加入库，见 [README-pipeline.md](README-pipeline.md)。

## 结构

```
src/lib/          读取层：articles、search、segment、glossary、annotate
src/lib/pipeline/ 自动更新管线：feed、crawl、translate、gates、db
src/pages/        首页、归档、文章页、搜索、/img
src/worker.ts     Worker 入口（adapter 的 fetch + 自己的 scheduled）
migrations/       D1 schema
scripts/          导入、上传图片
```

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

## 开发

```bash
pnpm install
pnpm db:local          # 应用 migrations 到本地 D1
pnpm images:local      # 图片进本地 R2
node scripts/import.ts --src ../GalNet-crawl --out import.sql
wrangler d1 execute galnet --local --persist-to .cloudflare/state --file=import.sql
pnpm dev
```

`scripts/import.ts` 输出 SQL 而不是逐条调 D1 API：整个 3,416 行导入是一条 `wrangler d1 execute --file`，而不是 3,416 次往返。

## 部署

见 [README-pipeline.md](README-pipeline.md)。
