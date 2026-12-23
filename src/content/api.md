# GalNet API

GalNet 中文档案的公开 JSON 接口。每篇文章同时返回中英文，按发布时间排序，游标分页。

- 基址：`https://galnet.cn/api`
- 格式：JSON（UTF-8）
- 鉴权：无
- 跨域：响应带 `Access-Control-Allow-Origin: *`，浏览器可直接发起 GET
- 缓存：成功响应带 `Cache-Control: public, max-age=60`

## 快速开始

```bash
# 最新 5 篇
curl "https://galnet.cn/api/articles?limit=5"

# 指定游戏内年月
curl "https://galnet.cn/api/articles?year=3309&month=7"

# 全文搜索
curl "https://galnet.cn/api/articles?q=%E5%A1%94%E6%97%8F"

# 单篇
curl "https://galnet.cn/api/articles/a-clash-of-titans"
```

## 列出文章

```
GET /api/articles
```

| 参数     | 类型    | 默认   | 说明                                                        |
| -------- | ------- | ------ | ----------------------------------------------------------- |
| `q`      | string  | —      | 全文搜索，中英文标题和正文都匹配；可与 `year`、`month` 组合 |
| `year`   | string  | —      | 游戏内年份，四位数字，如 `3309`                             |
| `month`  | string  | —      | 月份，`1`–`12`；必须与 `year` 同时使用                      |
| `limit`  | integer | `20`   | 每页条数，`1`–`100`；超过 `100` 按 `100` 处理               |
| `cursor` | string  | —      | 上一页返回的 `pagination.next`                              |
| `order`  | string  | `desc` | `desc` 新到旧，`asc` 旧到新                                 |

响应：

```json
{
  "data": [
    {
      "id": "a-clash-of-titans",
      "url": "https://www.elitedangerous.com/news/galnet/a-clash-of-titans",
      "published": "3301-07-19",
      "title": {
        "en": "A Clash of Titans",
        "zh": "泰坦之争"
      },
      "body": { "en": "…", "zh": "…" },
      "image": {
        "key": "d3d8abd0…",
        "url": "https://galnet.cn/img/d3d8abd0…"
      },
      "model": "hy4-flash",
      "translated_at": "2026-12-22T18:39:44.667Z",
      "updated_at": "…"
    }
  ],
  "pagination": {
    "next": "eyJwdWJsaXNoZWQiOiIzMzEyLTEyLTE3IiwiaWQiOiJhdXRob3JpdGllcy1pbi1rYWxpLXNodXQtZG93bi1yZXZ2dm9sdXRpb24tcGFydHktdG8ta2FsaS1zeXN0ZW0ifQ==",
    "limit": 20,
    "order": "desc"
  }
}
```

`pagination.next` 为 `null` 表示没有下一页。继续翻页时把它原样作为 `cursor` 传回：

```bash
curl "https://galnet.cn/api/articles?cursor=eyJwdWJsaXNoZWQi…"
```

游标编码了上一页最后一行的 `(published, id)`，与 `order` 配套使用。

## 单篇文章

```
GET /api/articles/{id}
```

```bash
curl "https://galnet.cn/api/articles/the-hunt-for-the-dedicant"
```

返回 `{"data": {…}}`，字段与列表接口相同。`id` 不存在或未发布时返回 `404`。

## 错误

失败时返回 `{"error": {…}}`：

| HTTP | `error.code`        | 含义                                             |
| ---- | ------------------- | ------------------------------------------------ |
| 400  | `invalid_parameter` | 参数缺失或格式错误，`error.message` 指出具体参数 |
| 404  | `not_found`         | 文章不存在                                       |
| 500  | `internal_error`    | 服务端错误                                       |

```json
{
  "error": {
    "code": "invalid_parameter",
    "message": "`limit` must be at least 1."
  }
}
```

`code` 是稳定的，客户端应判断它而不是 `message`。

## 速率限制

网关按客户端 IP 限流，**每秒 5 次请求**。超限时由网关直接返回 `429`，响应体不经过应用，因此没有
`error` 包装：

```json
{
  "code": "EXCEED_RATELIMIT",
  "message": "Client 203.0.113.7 exceeds rate limit."
}
```

## 数据说明

- **日期是游戏内时间。** `published` 形如 `3309-07-20`，不是现实日期；游戏内年份 = 现实年份 + 1286。
- **正文是纯文本。** 段落之间用空行（`\n\n`）分隔，不含 Markdown 或 HTML。
- **译文由模型生成。** `model` 记录生成该篇译文的模型，当前有 `hy4-flash` 和 `qwen3.8-flash`
  两种；`translated_at` 是翻译时间。
- **`image` 可能为 `null`。** 现有 3491 篇中 36 篇没有配图。
- **`updated_at` 是入库时间。** 文章发布后正文不再变动，这个字段不适合用来做条件请求。
- **一篇没有正文。** `adder-ship-kit` 原站只有配图，`body.en` 和 `body.zh` 都是空字符串。

## 版权

英文原文版权归 Frontier Developments plc。中文译文以
[CC BY-NC-ND 4.0](https://creativecommons.org/licenses/by-nc-nd/4.0/) 授权，转载时请注明出处。
