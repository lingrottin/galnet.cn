#!/usr/bin/env node
/**
 * Regenerate the glossary descriptions with Qwen3.8-flash.
 *
 * The first descriptions were written by hand; this harness replaces them with
 * a two-step model pass:
 *
 *   1. English: the first prose paragraph of the concept's Fandom page plus up
 *      to three GalNet excerpts in which the term appears.
 *   2. Chinese: the English description translated with the glossary's own
 *      renderings, so a description uses the same terms as the reader entries.
 *
 * Fandom pages are fetched through the MediaWiki API and cached per concept in
 * `glossary/fandom/`; the local wiki dump is still downloading, so the API is
 * the source and the cache is what makes reruns cheap. The API sits behind
 * Cloudflare and answers only to a `wikiteam3` User-Agent.
 *
 * The model is called with thinking disabled: `enable_thinking: false` and
 * `reasoning_effort: "none"`.
 *
 * Usage:
 *   node --env-file=.env scripts/glossary-describe.ts --only federal-security-service,thargoid
 *   node --env-file=.env scripts/glossary-describe.ts --limit 5
 *   node --env-file=.env scripts/glossary-describe.ts
 *   node --env-file=.env scripts/glossary-describe.ts --write
 *
 * `--write` merges the Chinese descriptions into `glossary/descriptions.json`
 * (the builder then injects them into `concepts.json`). The previous file is
 * kept as `descriptions.prev.json`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseHTML } from "linkedom";
import type { Abbreviation, Concept } from "../lib/glossary-manifest.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const GLOSSARY_DIR = path.join(ROOT, "glossary");
const CONCEPTS_PATH = path.join(GLOSSARY_DIR, "concepts.json");
const ABBREVIATIONS_PATH = path.join(GLOSSARY_DIR, "abbreviations.json");
const DESCRIPTIONS_PATH = path.join(GLOSSARY_DIR, "descriptions.json");
const CACHE_PATH = path.join(GLOSSARY_DIR, "descriptions.qwen.json");
const FANDOM_DIR = path.join(GLOSSARY_DIR, "fandom");
const DB_PATH = path.join(ROOT, "data/galnet.sqlite");

const MODEL = "qwen3.8-flash";
/**
 * Bumped when the prompt changes in a way that makes old answers stale.
 *
 * Version 2 removed the "recent events" instruction: the first descriptions
 * often ended with what the term did in one GalNet article, which is not part
 * of the definition.
 */
const PROMPT_VERSION = 2;
const API = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions";
const FANDOM_API = "https://elite-dangerous.fandom.com/api.php";
const FANDOM_UA = "wikiteam3/1.0 (glossary description harvest)";

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(name);
const value = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const LIMIT = value("--limit") ? Number(value("--limit")) : null;
const CONCURRENCY = value("--concurrency") ? Number(value("--concurrency")) : 4;
const FORCE = flag("--force");
const REFRESH_FANDOM = flag("--refresh-fandom");
const WRITE = flag("--write");
const ONLY =
  value("--only")
    ?.split(",")
    .map((id) => id.trim())
    .filter(Boolean) ?? null;

const API_KEY = process.env.QWEN_API_KEY;
if (!API_KEY) throw new Error("QWEN_API_KEY is required. Run with --env-file=.env.");

interface FandomPage {
  title: string | null;
  extract: string | null;
  missing: boolean;
  fetched_at: string;
}

interface Snippet {
  published: string;
  title_en: string;
  text: string;
}

interface Item {
  description_en: string;
  description_zh: string;
  fandom_title: string | null;
  fandom_missing: boolean;
  snippets: Snippet[];
  at: string;
}

interface Cache {
  version: number;
  model: string;
  updated_at: string;
  items: Record<string, Item>;
}

interface Article {
  id: string;
  published: string;
  title_en: string;
  content_en: string;
  lower: string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function loadConcepts(): Concept[] {
  const manifest = JSON.parse(readFileSync(CONCEPTS_PATH, "utf8")) as { concepts: Concept[] };
  return manifest.concepts;
}

function loadAbbreviations(): Abbreviation[] {
  const manifest = JSON.parse(readFileSync(ABBREVIATIONS_PATH, "utf8")) as {
    abbreviations: Abbreviation[];
  };
  return manifest.abbreviations;
}

function loadCache(): Cache {
  if (!existsSync(CACHE_PATH)) {
    return { version: 1, model: MODEL, updated_at: "", items: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(CACHE_PATH, "utf8")) as Cache;
    return { ...parsed, items: parsed.items ?? {} };
  } catch {
    return { version: 1, model: MODEL, updated_at: "", items: {} };
  }
}

function saveCache(cache: Cache): void {
  cache.version = PROMPT_VERSION;
  cache.updated_at = new Date().toISOString();
  writeFileSync(CACHE_PATH, `${JSON.stringify(cache, null, 2)}\n`);
}

function loadArticles(): Article[] {
  if (!existsSync(DB_PATH)) {
    throw new Error(`${path.relative(ROOT, DB_PATH)} does not exist. Run pnpm seed first.`);
  }
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT id, published, title_en, content_en
           FROM articles
          WHERE status = 'published' AND content_en IS NOT NULL
          ORDER BY published DESC`,
      )
      .all() as unknown as Omit<Article, "lower">[];
    return rows.map((row) => ({
      ...row,
      lower: row.content_en.toLowerCase().replace(/[’]/g, "'"),
    }));
  } finally {
    db.close();
  }
}

/** A form that is all capitals must match case-sensitively, or "AX" hits "axis". */
function formPattern(form: string): RegExp {
  const escaped = escapeRegExp(form).replace(/['’]/g, "['’]");
  const flags = /[a-z]/.test(form) ? "i" : "";
  if (/^[A-Za-z][A-Za-z-]*$/.test(form)) {
    return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, flags);
  }
  return new RegExp(escaped, flags);
}

function containsForm(text: string, form: string): boolean {
  if (form.length < 2) return false;
  return formPattern(form).test(text);
}

function excerpt(content: string, pattern: RegExp, maxChars = 420): string {
  const match = pattern.exec(content);
  if (!match) return "";
  const at = match.index;
  const before = content.slice(0, at);
  const boundary = Math.max(
    before.lastIndexOf(". "),
    before.lastIndexOf("? "),
    before.lastIndexOf("! "),
    before.lastIndexOf("\n\n"),
  );
  const start = boundary < 0 ? Math.max(0, at - 120) : boundary + 1;
  const after = content.slice(at);
  const end = after.match(/[.!?](?=\s|$)/);
  let text = content
    .slice(start, at + (end ? end.index! + 1 : Math.min(after.length, 300)))
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars).replace(/\s+\S*$/, "")}…`;
  }
  return text;
}

function snippetsFor(
  concept: Concept,
  abbreviations: Abbreviation[],
  articles: Article[],
): Snippet[] {
  const out: Snippet[] = [];
  const seen = new Set<string>();
  const forms = [...concept.en, ...abbreviations.map((a) => a.abbreviation)];
  for (const form of forms) {
    const pattern = formPattern(form);
    const needle = form.toLowerCase().replace(/[’]/g, "'");
    for (const article of articles) {
      if (out.length >= 3) return out;
      if (seen.has(article.id)) continue;
      if (!article.lower.includes(needle)) continue;
      const text = excerpt(article.content_en, pattern);
      if (!text) continue;
      seen.add(article.id);
      out.push({ published: article.published, title_en: article.title_en, text });
    }
  }
  return out;
}

/** Remove the furniture around a wiki page's prose, then take the opening sentences. */
function extractProse(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const selectors = [
    "aside",
    "figure",
    "table",
    "blockquote",
    ".navbox",
    ".infobox",
    ".mw-empty-elt",
    "sup",
    ".reference",
    ".mw-editsection",
    ".toc",
    ".mw-indicators",
    ".printfooter",
    ".catlinks",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    ".quote",
  ];
  for (const selector of selectors) {
    for (const element of document.querySelectorAll(selector)) element.remove();
  }
  const root = document.querySelector(".mw-parser-output") ?? document.body;
  const text = (root.textContent ?? "")
    .replace(/\[\d+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return firstSentences(text);
}

const LEAD_DISCLAIMER =
  /^(This article|This page|For other uses|Not to be confused|This is about|For the|For other)/i;

function firstSentences(text: string, maxChars = 600): string {
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const kept: string[] = [];
  for (const sentence of sentences) {
    if (kept.length === 0 && LEAD_DISCLAIMER.test(sentence)) continue;
    kept.push(sentence);
    if (kept.length >= 3) break;
    if (kept.join(" ").length >= maxChars) break;
  }
  let out = kept.join(" ").trim();
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars).replace(/\s+\S*$/, "")}…`;
  }
  return out;
}

async function fetchJson(url: string): Promise<unknown> {
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": FANDOM_UA, Accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = `HTTP ${response.status}`;
        await sleep(800 * attempt);
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = message(error);
      if (attempt < 3) await sleep(800 * attempt);
    }
  }
  throw new Error(`Fandom request failed: ${lastError}`);
}

async function resolveTitle(title: string): Promise<{ title: string; missing: boolean }> {
  const url = `${FANDOM_API}?action=query&redirects=1&format=json&formatversion=2&titles=${encodeURIComponent(title)}`;
  const data = (await fetchJson(url)) as {
    query?: {
      redirects?: { from: string; to: string }[];
      pages?: { title: string; missing?: boolean }[];
    };
  };
  const redirect = data.query?.redirects?.[0];
  const page = data.query?.pages?.[0];
  return {
    title: redirect?.to ?? page?.title ?? title,
    missing: Boolean(page?.missing),
  };
}

async function parsePage(title: string): Promise<string> {
  const url = `${FANDOM_API}?action=parse&page=${encodeURIComponent(title)}&prop=text&format=json&formatversion=2`;
  const data = (await fetchJson(url)) as { parse?: { text?: string } };
  const html = data.parse?.text;
  if (!html) throw new Error(`no HTML for ${title}`);
  return html;
}

async function fandomFor(concept: Concept): Promise<FandomPage | null> {
  if (!concept.fandom_url) return null;
  const file = path.join(FANDOM_DIR, `${concept.id}.json`);
  if (!REFRESH_FANDOM && existsSync(file)) {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as FandomPage;
    } catch {
      // A truncated cache file is not worth special-casing; refetch it.
    }
  }
  const title = decodeURIComponent(concept.fandom_url.split("/wiki/")[1] ?? "").replace(/_/g, " ");
  let page: FandomPage;
  try {
    const resolved = await resolveTitle(title);
    if (resolved.missing) {
      page = {
        title: resolved.title,
        extract: null,
        missing: true,
        fetched_at: new Date().toISOString(),
      };
    } else {
      const html = await parsePage(resolved.title);
      const extract = extractProse(html);
      page = {
        title: resolved.title,
        extract: extract || null,
        missing: false,
        fetched_at: new Date().toISOString(),
      };
    }
  } catch (error) {
    console.warn(`  fandom ${concept.id}: ${message(error)}`);
    return null;
  }
  mkdirSync(FANDOM_DIR, { recursive: true });
  writeFileSync(file, `${JSON.stringify(page, null, 2)}\n`);
  await sleep(200);
  return page;
}

async function callModel(system: string, user: string, maxTokens: number): Promise<string> {
  const body = {
    model: MODEL,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: 0.2,
    max_tokens: maxTokens,
    enable_thinking: false,
    reasoning_effort: "none",
    response_format: { type: "json_object" },
  };
  let lastError = "";
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(API, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      if (response.status === 429 || response.status >= 500) {
        lastError = `HTTP ${response.status}`;
        await sleep(1000 * attempt);
        continue;
      }
      const raw = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${raw.slice(0, 300)}`);
      const data = JSON.parse(raw) as {
        choices?: { message?: { content?: string } }[];
        error?: { message?: string };
      };
      if (data.error) throw new Error(data.error.message);
      const content = data.choices?.[0]?.message?.content;
      if (!content) throw new Error("empty completion");
      return content;
    } catch (error) {
      lastError = message(error);
      if (attempt < 4) await sleep(1000 * 2 ** (attempt - 1));
    }
  }
  throw new Error(`model call failed: ${lastError}`);
}

function replyField(content: string, key: string): string {
  const cleaned = content
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in reply");
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  const value = parsed[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`reply has no "${key}" string`);
  return value.trim();
}

const EN_SYSTEM =
  "You write short factual definitions for a Chinese-language archive of Elite Dangerous " +
  "(34th-century) GalNet news. You describe in-universe subjects: organisations, technology, " +
  "locations, factions, people, events and jargon. You never mention translation, the model, " +
  "or these instructions.";

function describeEnglish(
  concept: Concept,
  abbreviations: Abbreviation[],
  fandom: FandomPage | null,
  snippets: Snippet[],
): Promise<string> {
  const fandomBlock = fandom?.extract
    ? `${fandom.title ? `Page: ${fandom.title}\n` : ""}${fandom.extract}`
    : fandom?.missing
      ? "(the wiki page does not exist)"
      : "(no wiki page for this term)";
  const snippetBlock = snippets.length
    ? snippets
        .map(
          (snippet, index) =>
            `[${index + 1}] ${snippet.published} — ${snippet.title_en}\n${snippet.text}`,
        )
        .join("\n\n")
    : "(none)";
  const forms = [concept.en[0], ...abbreviations.map((a) => a.abbreviation)].join(" / ");
  const user = `Write a definition of the term below.

TERM: ${forms}
CATEGORY: ${concept.category}
CHINESE RENDERING (context only; do not copy it into the answer): ${concept.zh}

FANDOM WIKI
${fandomBlock}

GALNET EXCERPTS
${snippetBlock}

Rules:
- Write in English only. Do not include Chinese characters.
- Write from an in-universe point of view: do not mention players, the game, its developers, or real-world events. Ignore wiki naming conventions such as "aka ...".
- This is a definition, not a news report. Describe only what the subject inherently is: its nature, purpose, structure, location, and lasting significance.
- Do not describe what the subject did in a particular article, what recently happened to it, or any event that belongs to one GalNet story. A fact that is true only of one news item is not part of the definition.
- The GalNet excerpts are for confirming names and basic facts only. Never summarize an article's event, and never use a date as a hook for a recent development.
- 1-2 sentences, plain prose. If a second sentence is needed, it must state another inherent fact, not an event.
- Use only the material above; do not invent facts. Paraphrase, do not copy sentences verbatim.
- Keep the names, places and conditions that belong to the definition. Do not compress a specific detail into a broader claim (for example, "the centre of the Core Systems" is not "the galactic centre"), and do not infer anything the material does not say.
- If the wiki and GalNet disagree, prefer the wiki definition. GalNet is only a check on names and basic facts.
- If there is no wiki page, rely on the GalNet excerpts for the inherent definition only.
- If there is almost no material, write the shortest accurate definition you can from the term and category.
- Do not add the English term in parentheses.

Return JSON only: {"description_en": "..."}`;
  return callModel(EN_SYSTEM, user, 700).then((reply) => replyField(reply, "description_en"));
}

const ZH_SYSTEM =
  "You translate Elite Dangerous glossary definitions into Simplified Chinese for Chinese " +
  "readers. You keep the site's terminology consistent and never add the English original in " +
  "parentheses.";

function glossaryLines(concepts: Concept[], abbreviations: Abbreviation[], text: string): string {
  const byForm = new Map<string, Set<string>>();
  for (const concept of concepts) {
    for (const form of concept.en) {
      if (!containsForm(text, form)) continue;
      const renderings = byForm.get(form) ?? new Set<string>();
      renderings.add(concept.zh);
      byForm.set(form, renderings);
    }
  }
  for (const abbreviation of abbreviations) {
    if (!containsForm(text, abbreviation.abbreviation)) continue;
    const renderings = byForm.get(abbreviation.abbreviation) ?? new Set<string>();
    renderings.add(abbreviation.expansion_zh);
    byForm.set(abbreviation.abbreviation, renderings);
  }
  return [...byForm.entries()]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([form, renderings]) => `- ${form} = ${[...renderings].join(" / ")}`)
    .join("\n");
}

function translateChinese(
  concept: Concept,
  abbreviations: Abbreviation[],
  descriptionEn: string,
  lines: string,
): Promise<string> {
  const forms = [concept.en[0], ...abbreviations.map((a) => a.abbreviation)].join(" / ");
  const user = `Translate the English definition into Simplified Chinese.

TERM (translate as): ${forms} = ${concept.zh}

GLOSSARY (use these exact renderings when the English form appears; when a form has several renderings, choose the one that fits the context)
${lines || "(none)"}

RULES
- Use the glossary renderings exactly; do not translate them differently.
- Translate everything into Chinese except place names and person names that are not in the glossary; keep those in English.
- Never transliterate a person name that is not in the glossary: write it exactly as in the English (for example, "Henson Duval", not "亨森·杜瓦尔").
- The English exception is only for place names and personal names. Translate organisation, company, product, ship and event names into Chinese even when they are proper names (for example, "Cordova Group" → "科尔多瓦集团", "Achilles Aerospace" → "阿喀琉斯航空航天公司").
- If an abbreviation is not in the glossary, expand it when the material gives the expansion, otherwise translate its meaning; do not leave an unknown abbreviation in English.
- Do not add parentheses or parenthetical glosses of any kind.
- Keep numbers, dates and quantities as they are.
- 1-2 sentences. Plain prose. No markdown, no bullet points.
- Keep the in-universe point of view: do not mention players, the game, or real-world events.
- Do not mention translation.

ENGLISH
${descriptionEn}

Return JSON only: {"description_zh": "..."}`;
  return callModel(ZH_SYSTEM, user, 600).then((reply) => replyField(reply, "description_zh"));
}

function repairChinese(
  concept: Concept,
  abbreviations: Abbreviation[],
  descriptionEn: string,
  previous: string,
  problem: string,
  lines: string,
): Promise<string> {
  const forms = [concept.en[0], ...abbreviations.map((a) => a.abbreviation)].join(" / ");
  const user = `Translate the English definition into Simplified Chinese.

TERM (translate as): ${forms} = ${concept.zh}

GLOSSARY (use these exact renderings when the English form appears; when a form has several renderings, choose the one that fits the context)
${lines || "(none)"}

RULES
- Use the glossary renderings exactly; do not translate them differently.
- Translate everything into Chinese except place names and person names that are not in the glossary; keep those in English.
- Never transliterate a person name that is not in the glossary: write it exactly as in the English (for example, "Henson Duval", not "亨森·杜瓦尔").
- The English exception is only for place names and personal names. Translate organisation, company, product, ship and event names into Chinese even when they are proper names (for example, "Cordova Group" → "科尔多瓦集团", "Achilles Aerospace" → "阿喀琉斯航空航天公司").
- If an abbreviation is not in the glossary, expand it when the material gives the expansion, otherwise translate its meaning; do not leave an unknown abbreviation in English.
- Do not add parentheses or parenthetical glosses of any kind.
- Keep numbers, dates and quantities as they are.
- 1-2 sentences. Plain prose. No markdown, no bullet points.
- Keep the in-universe point of view: do not mention players, the game, or real-world events.
- Do not mention translation.

The previous attempt was rejected: ${problem}
Previous attempt: ${previous}

Remove every parenthesis and its contents; the answer must contain no （ or ( characters.

ENGLISH
${descriptionEn}

Return JSON only: {"description_zh": "..."}`;
  return callModel(ZH_SYSTEM, user, 600).then((reply) => replyField(reply, "description_zh"));
}

function validateEn(text: string): string | null {
  if (/[一-鿿]/.test(text)) return "contains Chinese characters";
  if (text.length < 20) return `too short (${text.length})`;
  if (text.length > 600) return `too long (${text.length})`;
  return null;
}

function validateZh(text: string): string | null {
  if (!/[一-鿿]/.test(text)) return "no Chinese characters";
  if (text.length > 300) return `too long (${text.length})`;
  if (/[（(]/.test(text)) return "contains parentheses";
  if (/^(翻译|译文|Translation)/.test(text)) return "translation meta";
  return null;
}

async function processConcept(
  concept: Concept,
  articles: Article[],
  concepts: Concept[],
  abbreviations: Abbreviation[],
): Promise<Item> {
  const conceptAbbreviations = abbreviations.filter((a) => a.concept_id === concept.id);
  const fandom = await fandomFor(concept);
  const snippets = snippetsFor(concept, conceptAbbreviations, articles);
  let descriptionEn = await describeEnglish(concept, conceptAbbreviations, fandom, snippets);
  let problem = validateEn(descriptionEn);
  if (problem) {
    const forms = [concept.en[0], ...conceptAbbreviations.map((a) => a.abbreviation)].join(" / ");
    const retry = await callModel(
      EN_SYSTEM,
      `The previous answer was rejected: ${problem}\n\nRewrite it as 1-2 English sentences in JSON form {"description_en": "..."}. Describe only the inherent definition: no recent events, no what the subject did in one article, no date as a news hook.\n\nTERM: ${forms}\nCATEGORY: ${concept.category}\nFANDOM: ${fandom?.extract ?? "(none)"}\nGALNET:\n${snippets.map((s) => s.text).join("\n---\n") || "(none)"}`,
      700,
    );
    descriptionEn = replyField(retry, "description_en");
    problem = validateEn(descriptionEn);
    if (problem) throw new Error(`invalid English: ${problem}: ${descriptionEn}`);
  }
  const lines = glossaryLines(concepts, abbreviations, descriptionEn);
  let descriptionZh = await translateChinese(concept, conceptAbbreviations, descriptionEn, lines);
  problem = validateZh(descriptionZh);
  if (problem) {
    descriptionZh = await repairChinese(
      concept,
      conceptAbbreviations,
      descriptionEn,
      descriptionZh,
      problem,
      lines,
    );
    problem = validateZh(descriptionZh);
    if (problem) throw new Error(`invalid Chinese: ${problem}: ${descriptionZh}`);
  }
  return {
    description_en: descriptionEn,
    description_zh: descriptionZh,
    fandom_title: fandom?.title ?? null,
    fandom_missing: fandom?.missing ?? false,
    snippets,
    at: new Date().toISOString(),
  };
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  out.length = items.length;
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await run(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return out;
}

async function main(): Promise<void> {
  const concepts = loadConcepts();
  const abbreviations = loadAbbreviations();
  const cache = loadCache();
  const articles = loadArticles();
  let selected = ONLY ? concepts.filter((concept) => ONLY.includes(concept.id)) : concepts;
  if (ONLY && selected.length === 0)
    throw new Error(`--only matched no concept: ${ONLY.join(", ")}`);
  if (LIMIT !== null) selected = selected.slice(0, LIMIT);

  // A prompt change invalidates every cached answer, otherwise a rerun would
  // mix old and new definitions and nobody could tell which was which.
  const stale = cache.version !== PROMPT_VERSION;
  if (stale) cache.items = {};

  const pending = selected.filter((concept) => FORCE || stale || !cache.items[concept.id]);

  console.log(
    `concepts: ${concepts.length}, selected: ${selected.length}, pending: ${pending.length}, ` +
      `concurrency: ${CONCURRENCY}, model: ${MODEL}, prompt v${PROMPT_VERSION}` +
      `${stale ? " (cache invalidated)" : ""}`,
  );

  let done = 0;
  const failures: { id: string; error: string }[] = [];
  await mapLimit(pending, CONCURRENCY, async (concept) => {
    try {
      const item = await processConcept(concept, articles, concepts, abbreviations);
      cache.items[concept.id] = item;
      done += 1;
      if (done % 10 === 0 || pending.length <= 10) {
        console.log(`  ${done}/${pending.length} ${concept.id}: ${item.description_zh}`);
      }
      saveCache(cache);
    } catch (error) {
      failures.push({ id: concept.id, error: message(error) });
      console.warn(`  failed ${concept.id}: ${message(error)}`);
    }
  });

  saveCache(cache);
  console.log(`done: ${done} ok, ${failures.length} failed`);
  for (const failure of failures) console.log(`  ${failure.id}: ${failure.error}`);

  if (WRITE) {
    const descriptions = existsSync(DESCRIPTIONS_PATH)
      ? (JSON.parse(readFileSync(DESCRIPTIONS_PATH, "utf8")) as Record<string, string>)
      : {};
    for (const concept of concepts) {
      const item = cache.items[concept.id];
      if (item) descriptions[concept.id] = item.description_zh;
    }
    const backup = DESCRIPTIONS_PATH.replace(/\.json$/, ".prev.json");
    if (existsSync(DESCRIPTIONS_PATH)) renameSync(DESCRIPTIONS_PATH, backup);
    const sorted = Object.fromEntries(
      Object.entries(descriptions).sort(([a], [b]) => a.localeCompare(b)),
    );
    writeFileSync(DESCRIPTIONS_PATH, `${JSON.stringify(sorted, null, 2)}\n`);
    console.log(
      `wrote ${path.relative(ROOT, DESCRIPTIONS_PATH)} (${Object.keys(sorted).length} entries); ` +
        `backup ${path.basename(backup)}`,
    );
  }

  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
