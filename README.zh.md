# [GalNet.cn](https://galnet.cn)

GalNet（《精英：危险》游戏内的银河新闻）的完整存档与中文翻译。

## 在线使用

<https://galnet.cn>

## 自行部署

部署 GalNet.cn 可能需要一个**已绑定有效支付方式**的 Cloudflare 账户。

首先，你需要使用 [galnet-crawler](https://github.com/lingrottin/galnet-crawler) 从 [Frontier 官方网站](https://www.elitedangerous.com/news/galnet/)抓取 GalNet 新闻。

然后，你需要将这些新闻翻译成中文（或根据你的需求翻译成其他语言），以创建网站的初始数据集。

最后，你可以将这些文章导入到你的 Cloudflare D1 数据库中，并在 [Workers 配置文件](./cloudflare.config.ts)中添加相应的绑定，然后使用 [Cloudflare CLI](https://developers.cloudflare.com/cf/) 部署网站。（别用 Wrangler）

以上工作建议请 AI 助手完成。

## 版权声明

网站上展示的所有的英文文章以及对应的横幅图片版权归 Frontier Developments plc. 所有，GalNet.cn 仅将其存储以供阅读译文的时候参考，面向合法的《精英：危险》玩家阅读。

所有翻译后的中文文章版权归 GalNet.cn 所有，以 [知识共享 署名-非商业性使用-禁止演绎 4.0 国际许可协议（CC BY-NC-ND 4.0）](https://creativecommons.org/licenses/by-nc-nd/4.0/)发布。如果你遵守该许可协议，可以依照协议规定自由分享这些文章。

本仓库（<https://github.com/lingrottin/galnet.cn>）中发布的 GalNet.cn 源代码以 Apache-2.0 许可证发布，**但是以下文件除外**：

- [GalNet.cn 标志](./public/logo.svg)
- [GalNet.cn 标志（带印章背景，风格化版本）](./public/logo-seal-stylized.svg)
- [GalNet.cn 标志（带印章背景，非风格化版本）](./public/logo-seal-unstylized.svg)

这些文件是 GalNet.cn 的核心品牌资产及未注册商标。我们保留所有的权利。
