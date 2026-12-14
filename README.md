# [GalNet.cn](https://galnet.cn)

[[简体中文](./README.zh.md)]

Full archive and Chinese translation for GalNet (in-game Galactic news from Elite Dangerous).

## Use it Online

<https://galnet.cn>

## Deploy it Yourself

You may need a Cloudflare account **with a valid payment method** to deploy GalNet.cn.

First, you need to crawl GalNet news from
[official Frontier website](https://www.elitedangerous.com/news/galnet/) with
[galnet-crawler](https://github.com/lingrottin/galnet-crawler).

Then, you need to translate them to Chinese (or other languages based on your needs) to create a
starting dataset for the website.

Finally, you can import those articles to your Cloudflare D1 database, and add the bindings to
[the Workers configuration file](./cloudflare.config.ts), and deploy the website with
[Cloudflare CLI](https://developers.cloudflare.com/cf/). (Wrangler does not work!)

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
