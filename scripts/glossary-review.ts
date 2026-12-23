#!/usr/bin/env node
/**
 * Render `glossary/concepts.json` as a self-contained review page.
 *
 * The page is for the maintainer, not for readers: it shows every concept with
 * its Chinese description, English forms, category, Fandom link and the legacy
 * rows it came from. Descriptions are edited in `glossary/descriptions.json`;
 * this script only renders them.
 *
 * Usage:
 *   node scripts/glossary-review.ts
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const CONCEPTS_PATH = path.join(ROOT, "glossary/concepts.json");
const ABBREVIATIONS_PATH = path.join(ROOT, "glossary/abbreviations.json");
const QWEN_PATH = path.join(ROOT, "glossary/descriptions.qwen.json");
const OUT_PATH = path.join(ROOT, "glossary/review.html");

interface Concept {
  id: string;
  zh: string;
  en: string[];
  category: string;
  description: string | null;
  fandom_url: string | null;
  mark_in_article: boolean;
  legacy: string[];
  split: { zh: string; forms?: string[] }[];
}

const manifest = JSON.parse(readFileSync(CONCEPTS_PATH, "utf8")) as {
  generated_at: string;
  counts: Record<string, number>;
  concepts: Concept[];
};

interface QwenItem {
  description_en: string;
  fandom_title: string | null;
  fandom_missing: boolean;
}

const qwen = existsSync(QWEN_PATH)
  ? (JSON.parse(readFileSync(QWEN_PATH, "utf8")) as { items: Record<string, QwenItem> }).items
  : {};

interface Abbreviation {
  abbreviation: string;
  expansion_en: string;
  expansion_zh: string;
  concept_id: string | null;
  context_note: string | null;
  sort_order: number;
}

const abbreviations = (
  JSON.parse(readFileSync(ABBREVIATIONS_PATH, "utf8")) as { abbreviations: Abbreviation[] }
).abbreviations;

const CATEGORY_LABEL: Record<string, string> = {
  organisation: "组织",
  faction: "势力",
  person: "人物",
  ship: "舰船",
  technology: "科技",
  species: "种族",
  place: "地点",
  title: "头衔",
  jargon: "行话",
  other: "其他",
};

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const groups = new Map<string, Concept[]>();
for (const concept of manifest.concepts) {
  const list = groups.get(concept.category) ?? [];
  list.push(concept);
  groups.set(concept.category, list);
}
const categories = [...groups.keys()].sort((a, b) => {
  const order = Object.keys(CATEGORY_LABEL);
  return order.indexOf(a) - order.indexOf(b);
});

const abbreviationRows = abbreviations
  .slice()
  .sort((a, b) => a.sort_order - b.sort_order || a.abbreviation.localeCompare(b.abbreviation))
  .map(
    (a) =>
      `<div class="abbr"><code>${esc(a.abbreviation)}</code> = ${esc(a.expansion_zh)} <span>${esc(a.expansion_en)} → ${esc(a.concept_id ?? "—")}</span></div>`,
  )
  .join("\n");
const abbreviationSection = `<section class="abbreviations">
  <h2>缩写 <small>${abbreviations.length}</small></h2>
  <div class="abbr-list">${abbreviationRows}</div>
</section>`;

const sections = categories
  .map((category) => {
    const rows = groups.get(category)!;
    const cards = rows
      .map((c) => {
        const forms = c.en.map((f) => `<span class="form">${esc(f)}</span>`).join("");
        const link = c.fandom_url
          ? `<a class="wiki" href="${esc(c.fandom_url)}" target="_blank" rel="noreferrer">Fandom</a>`
          : `<span class="wiki missing">无条目</span>`;
        const mark = c.mark_in_article
          ? `<span class="badge on">正文标注</span>`
          : `<span class="badge off">不标注</span>`;
        const legacy = c.legacy.map((z) => esc(z)).join("、");
        const split = c.split.length
          ? `<div class="split">拆分自：${c.split.map((s) => esc(s.zh)).join("、")}</div>`
          : "";
        const desc = c.description
          ? `<p class="desc">${esc(c.description)}</p>`
          : `<p class="desc missing">（缺描述）</p>`;
        const item = qwen[c.id];
        const source = item
          ? `<details class="source"><summary>英文底稿${item.fandom_title ? ` · ${esc(item.fandom_title)}` : " · 无 Fandom 页"}</summary><p>${esc(item.description_en)}</p></details>`
          : "";
        return `<article class="card" data-id="${esc(c.id)}" data-category="${esc(category)}">
  <header>
    <div class="names">
      <h3>${esc(c.zh)}</h3>
      <div class="forms">${forms}</div>
    </div>
    <div class="meta">${mark}${link}</div>
  </header>
  ${desc}
  ${source}
  <footer>
    <code>${esc(c.id)}</code>
    <span class="legacy">旧表：${legacy}</span>
    ${split}
  </footer>
</article>`;
      })
      .join("\n");
    return `<section data-category="${esc(category)}">
  <h2>${esc(CATEGORY_LABEL[category] ?? category)} <small>${rows.length}</small></h2>
  ${cards}
</section>`;
  })
  .join("\n");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>术语表复核 · GalNet.cn</title>
<style>
  :root {
    --bg: #0d1117;
    --panel: #161b22;
    --panel-2: #1c2330;
    --line: #2b3442;
    --text: #e6edf3;
    --muted: #8b98a9;
    --accent: #58a6ff;
    --good: #3fb950;
    --warn: #d29922;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 15px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", sans-serif;
  }
  header.top {
    position: sticky;
    top: 0;
    z-index: 10;
    display: flex;
    flex-wrap: wrap;
    gap: 16px;
    align-items: center;
    padding: 14px 24px;
    background: rgba(13, 17, 23, .92);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--line);
  }
  header.top h1 { font-size: 18px; margin: 0; font-weight: 600; }
  header.top .counts { color: var(--muted); font-size: 13px; }
  header.top input {
    margin-left: auto;
    min-width: 240px;
    padding: 8px 12px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--panel);
    color: var(--text);
    font: inherit;
  }
  main { padding: 24px; max-width: 1200px; margin: 0 auto; }
  section { margin-bottom: 36px; }
  section h2 {
    font-size: 16px;
    letter-spacing: .04em;
    color: var(--muted);
    border-bottom: 1px solid var(--line);
    padding-bottom: 6px;
    margin: 0 0 14px;
  }
  section h2 small { color: var(--accent); font-weight: 400; }
  .card {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 14px 16px;
    margin-bottom: 10px;
  }
  .card header { display: flex; gap: 12px; align-items: flex-start; }
  .names { flex: 1; min-width: 0; }
  .names h3 { margin: 0; font-size: 16px; }
  .forms { margin-top: 2px; }
  .form {
    display: inline-block;
    margin-right: 6px;
    padding: 1px 7px;
    border-radius: 5px;
    background: var(--panel-2);
    color: var(--muted);
    font-size: 12.5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .meta { display: flex; gap: 8px; align-items: center; flex-shrink: 0; }
  .badge {
    font-size: 12px;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--line);
  }
  .badge.on { color: var(--good); border-color: rgba(63, 185, 80, .4); }
  .badge.off { color: var(--muted); }
  .wiki { font-size: 12px; color: var(--accent); text-decoration: none; }
  .wiki.missing { color: var(--warn); }
  .desc { margin: 10px 0 8px; color: var(--text); }
  .desc.missing { color: var(--warn); }
  .source { margin: 4px 0 8px; font-size: 13px; }
  .source summary { cursor: pointer; color: var(--accent); }
  .source p { margin: 6px 0 0; color: var(--muted); }
  footer { display: flex; flex-wrap: wrap; gap: 10px; align-items: baseline; font-size: 12px; color: var(--muted); }
  footer code { color: var(--accent); }
  .split { color: var(--warn); }
  .abbr-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 8px; }
  .abbr { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; font-size: 13px; }
  .abbr code { color: var(--accent); }
  .abbr span { color: var(--muted); }
  .hidden { display: none !important; }
</style>
</head>
<body>
<header class="top">
  <h1>术语表复核</h1>
  <span class="counts">${manifest.counts.concepts} 个概念 · ${manifest.counts.translation_entries} 条翻译 · ${manifest.counts.abbreviations} 条缩写 · 描述 ${manifest.counts.with_description}/${manifest.counts.concepts}</span>
  <input id="q" type="search" placeholder="搜索中文、英文或 id…">
</header>
<main>
${abbreviationSection}
${sections}
</main>
<script>
  const q = document.getElementById("q");
  q.addEventListener("input", () => {
    const needle = q.value.trim().toLowerCase();
    document.querySelectorAll(".card").forEach((card) => {
      card.classList.toggle("hidden", needle && !card.textContent.toLowerCase().includes(needle));
    });
    document.querySelectorAll("section").forEach((section) => {
      const visible = [...section.querySelectorAll(".card")].some((c) => !c.classList.contains("hidden"));
      section.classList.toggle("hidden", !visible);
    });
  });
</script>
</body>
</html>
`;

writeFileSync(OUT_PATH, html);
console.log(
  `wrote glossary/review.html: ${manifest.counts.concepts} concepts, ${categories.length} categories`,
);
