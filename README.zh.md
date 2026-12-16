# [GalNet.cn](https://galnet.cn)

GalNet（《精英：危险》游戏内的银河新闻）的完整存档与中文翻译。

## 在线使用

`galnet.cn` 正在进行 ICP 备案，期间停止访问。然而你可以使用下面的备份站点：

<https://galnet.enita.cn>

## 本地开发

开发时站点读取本地 SQLite 文件，因此开发循环不会触碰云端数据库。`node:sqlite` 是 Node 26 内置的，无需安装任何东西。

```sh
pnpm install --frozen-lockfile
cp .env.example .env.cloudbase   # 凭据，供需要访问云端的脚本使用
pnpm seed                        # 把云端数据库复制到 data/galnet.sqlite
pnpm dev                         # http://localhost:4321
```

`pnpm seed` 需要 `.env.cloudbase` 里的凭据；`pnpm dev` 不需要。如果你用的是存档导出而不是线上环境，先用 `pnpm import:apply` 填充云端数据库。

## 自行部署

站点运行在腾讯云 CloudBase 上：HTTP 云函数提供 Astro 站点，Event 云函数按定时器运行更新流水线，PostgreSQL 保存文章和术语表，CloudBase PG 云存储保存横幅图片。翻译使用 CloudBase AI 的内置 `cloudbase` 模型分组（hy4-flash），按环境套餐额度计费，不需要额外的模型 API Key。

你需要一个已开通 PostgreSQL 和云开发 AI 能力的 CloudBase 环境。

首先，使用 [galnet-crawler](https://github.com/lingrottin/galnet-crawler) 从 [Frontier 官方网站](https://www.elitedangerous.com/news/galnet/)抓取 GalNet 新闻。

然后翻译这些新闻（或导入已有译文），以创建网站的初始数据集。

通过 CloudBase CLI 或控制台应用 [`cloudbase/migrations`](./cloudbase/migrations) 中的数据库结构，然后导入存档：

```sh
node --env-file=.env.cloudbase scripts/import-pg.ts --out cloudbase-import/pg-import.jsonl
node --env-file=.env.cloudbase scripts/apply-pg-import.ts
node --env-file=.env.cloudbase scripts/images-cloudbase.ts
```

构建并部署两个云函数：

```sh
pnpm build:cloudbase          # cloudbase-dist/galnet-web + galnet-pipeline
```

将两个目录分别部署为云函数，把 `CLOUDBASE_ENV_ID` 和 `CLOUDBASE_API_KEY` 设为函数环境变量，把网关路由 `/` 和 `/api` 绑定到 `galnet-web`，并给 `galnet-pipeline` 添加定时触发器。随后执行一次 `pnpm sitemap` 生成 sitemap 数据文件。完整步骤见 [AGENTS.md](./AGENTS.md) 和 [docs/auto-update-pipeline.zh.md](./docs/auto-update-pipeline.zh.md)。

流水线每天运行一次。Frontier 每三到四天才发布一次新闻，而 PostgreSQL 实例按**活跃时间窗**计费——只要五分钟内数据库被访问过就按固定额度计费，无论这一窗里只有一条查询还是五百条——所以每天一次足够，一天多次只是浪费额度。

以上工作建议请 AI 助手完成。

## 版权声明

网站上展示的所有的英文文章以及对应的横幅图片版权归 Frontier Developments plc. 所有，GalNet.cn 仅将其存储以供阅读译文的时候参考，面向合法的《精英：危险》玩家阅读。

所有翻译后的中文文章版权归 GalNet.cn 所有，以 [知识共享 署名-非商业性使用-禁止演绎 4.0 国际许可协议（CC BY-NC-ND 4.0）](https://creativecommons.org/licenses/by-nc-nd/4.0/)发布。如果你遵守该许可协议，可以依照协议规定自由分享这些文章。

本仓库（<https://github.com/lingrottin/galnet.cn>）中发布的 GalNet.cn 源代码以 Apache-2.0 许可证发布，**但是以下文件除外**：

- [GalNet.cn 标志](./public/logo.svg)
- [GalNet.cn 标志（带印章背景，风格化版本）](./public/logo-seal-stylized.svg)
- [GalNet.cn 标志（带印章背景，非风格化版本）](./public/logo-seal-unstylized.svg)

这些文件是 GalNet.cn 的核心品牌资产及未注册商标。我们保留所有的权利。
