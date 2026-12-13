---
layout: ../layouts/Prose.astro
title: API
description: GalNet 中文档案的公开 JSON API：中英文文章、游标分页、全文搜索，每分钟 60 次请求。
---

# API

公开的 JSON 接口，中英文文章都提供。无需密钥，按客户端限速。

站点上的文章一旦发布就立刻出现在接口里——两者读的是同一个数据库。

## 约定

所有响应都是 JSON 对象，永远不是裸数组：

```json
{ "data": ..., "pagination": ... }
```

出错时：

```json
{ "error": { "code": "rate_limited", "message": "...", "retry_after": 60 } }
```

`code` 是稳定的，客户端应该判断它，而不是判断 `message`。

跨域已开放（`Access-Control-Allow-Origin: *`），浏览器里可以直接取。

## 列出文章

```
GET /api/articles
```

| 参数 | 说明 |
| --- | --- |
| `q` | 全文搜索，中英文都查 |
| `year` | 游戏内年份，如 `3309` |
| `month` | 月份 1–12，需要同时给 `year` |
| `limit` | 每页条数，1–100，默认 20 |
| `cursor` | 上一页返回的 `pagination.next` |
| `order` | `desc`（默认，新到旧）或 `asc` |

```bash
curl "https://galnet.cn/api/articles?year=3309&month=7&limit=2"
```

```json
{
  "data": [
    {
      "id": "the-hunt-for-the-dedicant",
      "url": "https://www.elitedangerous.com/news/galnet/the-hunt-for-the-dedicant",
      "published": "3309-07-20",
      "title": { "en": "...", "zh": "..." },
      "body": { "en": "...", "zh": "..." },
      "image": { "key": "…", "url": "https://galnet.cn/img/…" },
      "model": "qwen3.8-flash",
      "translated_at": "2026-12-14T02:04:00.000Z",
      "updated_at": "2026-12-14T02:04:00.000Z"
    }
  ],
  "pagination": { "next": "eyJwdWJsaXNoZWQiOi…", "limit": 2, "order": "desc" }
}
```

`next` 为 `null` 表示没有下一页。把它原样传回 `cursor` 即可继续。

**为什么是游标不是页码**：新文章随时会入库，用 `offset` 翻页会让中途插入的行把后面的内容整体推开，结果是某些文章被跳过、某些被重复——而且只有客户端会发现。

## 单篇文章

```
GET /api/articles/:id
```

```bash
curl "https://galnet.cn/api/articles/the-hunt-for-the-dedicant"
```

返回 `{ "data": { … } }`，字段同上。未知 id 返回 404。

## 限速

每个客户端每分钟 **60 次**请求。

超限返回 `429`，带 `Retry-After` 头：

```
HTTP/1.1 429 Too Many Requests
Retry-After: 60
```

计数由 Cloudflare 的 rate-limit 绑定完成，按边缘节点分别计。这意味着实际额度比 60 高一倍到几倍——这是有意为之。这个限制的目的是防止有人用循环把 3,416 篇文章一次抽干，不是做付费配额。真要绕开也能绕开，拿到的是公开数据，代价是几毫秒的数据库时间。

## 数据说明

- **日期是游戏内日期**。`3309-07-20` 对应现实中的 2025 年，不是笔误。转换规则是游戏内年份 = 现实年份 + 1286。
- **`body` 的段落分隔是 `\n\n`**。正文是纯文本，不含 Markdown 或 HTML。
- **译文是模型生成的**，`model` 字段记录了是哪一次。早期文章用的是 `hy4-flash`，新的是 `qwen3.8-flash`。
- **`image` 可能为 `null`**。3,416 篇里有 35 篇没有配图。
- **`updated_at` 是入库时间，不是文章时间**。文章发布后内容不再变，所以拿它做 `If-Modified-Since` 之类的判断没有意义。

## 版权

英文原文版权归 Frontier Developments plc；中文译文以 [CC BY-NC-ND 4.0](https://creativecommons.org/licenses/by-nc-nd/4.0/) 授权。转载时请注明来源。
