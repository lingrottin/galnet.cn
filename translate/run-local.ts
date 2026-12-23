#!/usr/bin/env node
/**
 * Local full-archive translation harness.
 *
 * This is the archive harness from `GalNet-crawl` (commit b0f5140) rebuilt for
 * this repository. The shape is the same on purpose: the gates, the protected
 * spans, the lazy glossary selection and the retry/reject bookkeeping were tuned
 * against 3,416 articles, and re-deriving them would mean re-discovering the
 * same failures.
 *
 * What is different:
 *
 *   - Articles come from the local SQLite database (`data/galnet.sqlite`), not
 *     from `results/markdown`. The harness forces `GALNET_DB=sqlite`; it never
 *     reads the cloud database.
 *   - The system prompt is a file (`translate/system-prompt.md`) authored by
 *     hand. The harness appends the core glossary block; it does not invent the
 *     translation rules.
 *   - Output is per-month JSON under `translation-out/`, resumable by article
 *     id. Nothing is written to the database; a separate apply step decides
 *     what the site sees.
 *   - A failed article is retried on its own, with its previous draft and the
 *     gate failures, instead of re-sending the whole batch. A good translation
 *     is not paid for twice.
 *
 * Usage:
 *   node translate/run-local.ts [--limit 50] [--batch 8] [--dry-run]
 *   node translate/run-local.ts --year 3301 --month 02
 *
 * The default model endpoint is CloudBase AI (`hy4-flash`), reached with the
 * environment's own API key. `--base-url` and `--api-key-env` select another
 * OpenAI-compatible endpoint; `--model` overrides the model name.
 *
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { findProtectedSpans, type ProtectedSpan } from "../lib/pipeline/protect.ts";
import { failureHint, runArchiveGates } from "../lib/pipeline/gates.ts";
import {
  abbreviationsIn,
  coreTermLines,
  glossaryFor,
  loadGlossary,
  type AbbreviationCandidate,
  type Glossary,
} from "../lib/pipeline/translate.ts";
import { cloudbaseAiBase } from "../src/lib/config.ts";

/**
 * The harness is local-only. Set this before the first query; `store.ts` reads
 * it when it chooses a backend, and the npm script sets it too, so a stray
 * `.env.cloudbase` cannot turn a local run into a billed one.
 */
process.env.GALNET_DB = "sqlite";

const { sql } = await import("../src/lib/store.ts");

/* ------------------------------------------------------------------- args -- */

interface Args {
  limit: number;
  batch: number;
  year: number | null;
  month: number | null;
  attempts: number;
  outDir: string;
  promptFile: string;
  model: string | null;
  baseUrl: string | null;
  apiKeyEnv: string;
  force: boolean;
  dryRun: boolean;
  resume: boolean;
  /** Path to a file of article ids to translate, one per line. */
  idsFile: string | null;
}

function parseArgs(argv: string[]): Args {
  const value = (name: string): string | null => {
    const i = argv.indexOf(name);
    return i >= 0 ? (argv[i + 1] ?? null) : null;
  };
  const number = (name: string, fallback: number): number => {
    const raw = value(name);
    if (raw === null) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw new Error(`${name} expects a number, got ${raw}`);
    return parsed;
  };
  const args: Args = {
    limit: number("--limit", Infinity),
    batch: number("--batch", 8),
    year: value("--year") === null ? null : number("--year", 0),
    month: value("--month") === null ? null : number("--month", 0),
    attempts: number("--attempts", 3),
    outDir: value("--out") ?? "translation-out",
    promptFile: value("--prompt") ?? "translate/system-prompt.md",
    model: value("--model"),
    baseUrl: value("--base-url"),
    apiKeyEnv: value("--api-key-env") ?? "CLOUDBASE_API_KEY",
    force: argv.includes("--force"),
    dryRun: argv.includes("--dry-run"),
    resume: !argv.includes("--no-resume"),
    idsFile: value("--ids"),
  };
  if (args.batch < 1) throw new Error("--batch must be at least 1");
  if (args.attempts < 1) throw new Error("--attempts must be at least 1");
  if (args.limit < 0) throw new Error("--limit must not be negative");
  return args;
}

/* ------------------------------------------------------------------ types -- */

interface Article {
  id: string;
  url: string;
  published: string;
  title_en: string;
  content_en: string;
}

interface BatchItem {
  article: Article;
  spans: ProtectedSpan[];
}

interface BatchReplyEntry {
  id: string;
  title: string;
  content: string;
}

interface GateResult {
  gate: string;
  passed: boolean;
  detail?: string;
  advisory?: boolean;
}

interface TranslatedRecord {
  id: string;
  url: string;
  published: string;
  title_en: string;
  title_zh: string;
  content_en_chars: number;
  content_zh: string;
  glossary_used: Record<string, string>;
  protected_spans: string[];
  model: string;
  attempts: number;
  translated_at: string;
  gates: GateResult[];
}

interface RejectRecord {
  id: string;
  url: string;
  published: string;
  title_en: string;
  title_zh: string | null;
  content_en: string;
  content_zh: string | null;
  char_ratio: number | null;
  failed_gates: { gate: string; detail: string | null }[];
  at: string;
}

interface FailureRecord {
  id: string;
  url: string;
  published: string;
  error: string;
  gate?: string;
  at: string;
}

interface Usage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
}

interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/* ------------------------------------------------------------------ prompt -- */

/**
 * Strip HTML comments from the prompt file.
 *
 * The file is a hand-edited document, so comments are where the author leaves
 * themselves notes. They are not instructions for the model.
 */
function stripComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, "").trim();
}

async function loadSystemPrompt(file: string): Promise<string> {
  if (!existsSync(file)) {
    throw new Error(
      `system prompt not found: ${file}\n` +
        "Write the translation rules there first; the harness does not embed them.",
    );
  }
  const text = stripComments(await readFile(file, "utf8"));
  if (!text) {
    throw new Error(
      `system prompt is empty: ${file}\n` +
        "The file is a template; replace the comment with your own rules.",
    );
  }
  return text;
}

function coreBlock(glossary: Glossary): string {
  const lines = coreTermLines(glossary);
  return lines
    ? `\n\nCORE GLOSSARY (always use these renderings; they occur in almost every article)\n${lines}`
    : "";
}

function termBlock(terms: Record<string, string>): string {
  if (Object.keys(terms).length === 0) return "";
  return (
    "\nGLOSSARY FOR THIS BATCH (authoritative; use these exact renderings)\n" +
    Object.entries(terms)
      .map(([en, zh]) => `${en} = ${zh}`)
      .join("\n") +
    "\n"
  );
}

function abbreviationBlock(abbreviations: AbbreviationCandidate[]): string {
  const groups = new Map<string, AbbreviationCandidate[]>();
  for (const candidate of abbreviations) {
    const list = groups.get(candidate.abbreviation) ?? [];
    list.push(candidate);
    groups.set(candidate.abbreviation, list);
  }
  if (groups.size === 0) return "";
  return (
    "\nABBREVIATIONS IN THIS BATCH (the source uses each of these; choose the meaning that fits each article)\n" +
    [...groups]
      .map(
        ([abbr, candidates]) =>
          `- ${abbr}: ${candidates
            .map(
              (c) =>
                `${c.expansionEn} = ${c.expansionZh}${c.contextNote ? ` [${c.contextNote}]` : ""}`,
            )
            .join(" | ")}`,
      )
      .join("\n") +
    "\n"
  );
}

interface RetryDraft {
  title: string;
  content: string;
  hint: string;
}

function userPrompt(
  items: BatchItem[],
  terms: Record<string, string>,
  abbreviations: AbbreviationCandidate[],
  retries: Map<string, RetryDraft>,
): string {
  const blocks = items
    .map((item) => {
      const designations = item.spans.length
        ? `\n<keep_verbatim>${item.spans.map((s) => s.text).join(" | ")}</keep_verbatim>`
        : "";
      const retry = retries.get(item.article.id);
      const previous = retry
        ? `\n<previous_attempt id="${item.article.id}">\n<title>${retry.title}</title>\n<content>${retry.content}</content>\n</previous_attempt>\n<failure>${retry.hint}</failure>`
        : "";
      return [
        `<article id="${item.article.id}">`,
        `<title>${item.article.title_en}</title>`,
        designations.trim(),
        item.article.content_en,
        `</article>`,
        previous,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");

  return `${termBlock(terms)}${abbreviationBlock(abbreviations)}
Translate each article below into Simplified Chinese.

Return one JSON object, no prose:
{"articles":[{"id":"<id from the article tag>","title":"<translated title>","content":"<translated body>"}]}

Rules for this response:
- Keep every "id" exactly as given.
- Keep the "\\n\\n" paragraph breaks inside content.
- <keep_verbatim> lists designations that must appear character for character in the
  Chinese text. It is metadata: never copy the tag, or the words around it, into
  your output.
- Translate the <title> line. The title is part of the article.
${blocks}`;
}

/* ------------------------------------------------------------------- http -- */

class FatalError extends Error {}

async function callModel(
  config: ModelConfig,
  messages: { role: "system" | "user" | "assistant"; content: string }[],
  attempt = 0,
): Promise<{ raw: string; usage: Usage | null }> {
  const maxAttempts = 4;
  try {
    const res = await fetch(config.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature: 0.3,
        // The thinking model burns the output budget before any translation
        // appears. Both flags are sent because different gateways honour
        // different names.
        enable_thinking: false,
        reasoning_effort: "none",
        max_tokens: 16_000,
        response_format: { type: "json_object" },
        stream: false,
      }),
      signal: AbortSignal.timeout(240_000),
    });

    if (!res.ok) {
      const body = await res.text();
      if (res.status === 401 || res.status === 402 || res.status === 403) {
        throw new FatalError(`HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt + 1 < maxAttempts) {
        const wait = Math.min(30_000, 1000 * 2 ** attempt);
        console.warn(`  HTTP ${res.status}, retrying in ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
        return callModel(config, messages, attempt + 1);
      }
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    const choice = data.choices?.[0];
    if (choice?.finish_reason === "length") {
      throw new Error("output truncated (finish_reason=length)");
    }
    const content = choice?.message?.content;
    if (!content) throw new Error("empty response");
    return {
      raw: content,
      usage: data.usage
        ? {
            promptTokens: data.usage.prompt_tokens ?? 0,
            completionTokens: data.usage.completion_tokens ?? 0,
            cachedTokens: data.usage.prompt_tokens_details?.cached_tokens ?? 0,
          }
        : null,
    };
  } catch (err) {
    if (err instanceof FatalError) throw err;
    if (attempt + 1 < maxAttempts) {
      const wait = Math.min(30_000, 1000 * 2 ** attempt);
      console.warn(`  ${(err as Error).message}; retrying in ${wait}ms`);
      await new Promise((r) => setTimeout(r, wait));
      return callModel(config, messages, attempt + 1);
    }
    throw err;
  }
}

/** Extract the JSON payload, tolerating fences and stray prose around it. */
function parseReply(raw: string): BatchReplyEntry[] {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/, "").replace(/```\s*$/, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) text = text.slice(start, end + 1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("response is not valid JSON");
  }
  const entries = (parsed as { articles?: unknown }).articles;
  if (!Array.isArray(entries)) throw new Error('response has no "articles" array');
  return entries.map((entry) => {
    const o = entry as Record<string, unknown>;
    return {
      id: String(o.id ?? ""),
      title: typeof o.title === "string" ? o.title : "",
      content: typeof o.content === "string" ? o.content : "",
    };
  });
}

/* ------------------------------------------------------------------ files -- */

function monthFile(outDir: string, published: string): string {
  const [year, month] = published.split("-");
  return path.join(outDir, year, `${month}.json`);
}

async function saveRecords(outDir: string, records: TranslatedRecord[]): Promise<void> {
  const byFile = new Map<string, TranslatedRecord[]>();
  for (const record of records) {
    const file = monthFile(outDir, record.published);
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file)!.push(record);
  }
  for (const [file, list] of byFile) {
    let existing: TranslatedRecord[] = [];
    try {
      existing = JSON.parse(await readFile(file, "utf8")) as TranslatedRecord[];
    } catch {
      // New file.
    }
    const merged = new Map(existing.map((record) => [record.id, record]));
    for (const record of list) merged.set(record.id, record);
    const ordered = [...merged.values()].sort(
      (a, b) => a.published.localeCompare(b.published) || a.id.localeCompare(b.id),
    );
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(ordered, null, 2) + "\n", "utf8");
  }
}

/** Every article id already present in the output, for a resumable run. */
async function doneIds(outDir: string): Promise<Set<string>> {
  const done = new Set<string>();
  let years;
  try {
    years = await readdir(outDir, { withFileTypes: true });
  } catch {
    return done;
  }
  for (const year of years) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const dir = path.join(outDir, year.name);
    for (const file of (await readdir(dir)).filter((name) => name.endsWith(".json"))) {
      try {
        const records = JSON.parse(await readFile(path.join(dir, file), "utf8")) as {
          id?: string;
        }[];
        for (const record of records) if (record.id) done.add(record.id);
      } catch {
        // A truncated file from a killed run; the article will be re-translated.
      }
    }
  }
  return done;
}

async function readJsonArray<T>(file: string): Promise<T[]> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T[];
  } catch {
    return [];
  }
}

async function archiveRejects(outDir: string, rejects: RejectRecord[]): Promise<void> {
  const file = path.join(outDir, "rejects.json");
  const prior = await readJsonArray<RejectRecord>(file);
  const merged = new Map<string, RejectRecord>();
  for (const record of prior) {
    merged.set(`${record.id}#${record.failed_gates[0]?.gate ?? ""}`, record);
  }
  for (const record of rejects) {
    merged.set(`${record.id}#${record.failed_gates[0]?.gate ?? ""}`, record);
  }
  await writeFile(file, JSON.stringify([...merged.values()], null, 2) + "\n", "utf8");
}

async function saveFailures(
  outDir: string,
  failures: FailureRecord[],
  done: Set<string>,
): Promise<void> {
  const file = path.join(outDir, "failures.json");
  const prior = await readJsonArray<FailureRecord>(file);
  const merged = new Map(prior.map((record) => [record.id, record]));
  for (const record of failures) merged.set(record.id, record);
  for (const id of done) merged.delete(id);
  await writeFile(
    file,
    JSON.stringify(
      [...merged.values()].sort((a, b) => a.id.localeCompare(b.id)),
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

/* ------------------------------------------------------------------- main -- */

async function loadArticles(): Promise<Article[]> {
  return sql<Article>(
    `SELECT id, url, published, title_en AS "title_en", coalesce(content_en, '') AS "content_en"
     FROM articles
     WHERE status = 'published'
     ORDER BY published, id`,
  );
}

/** Accept either a bare API root or a full chat-completions URL. */
function normalizeEndpoint(url: string): string {
  const trimmed = url.replace(/\/+$/, "");
  return trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
}

function resolveModel(args: Args): ModelConfig {
  const hasCloudbase = Boolean(process.env.CLOUDBASE_ENV_ID && process.env.CLOUDBASE_API_KEY);
  const rawBase =
    args.baseUrl ?? process.env.TRANSLATE_BASE_URL ?? (hasCloudbase ? cloudbaseAiBase() : "");
  const baseUrl = rawBase ? normalizeEndpoint(rawBase) : "";
  const apiKey = process.env[args.apiKeyEnv] ?? "";
  const model = args.model ?? process.env.TRANSLATE_MODEL ?? "hy4-flash";
  return { baseUrl, apiKey, model };
}

const args = parseArgs(process.argv.slice(2));
const outDir = path.resolve(args.outDir);
const promptFile = path.resolve(args.promptFile);

const systemPrompt = await loadSystemPrompt(promptFile);
const glossary = await loadGlossary();
const allArticles = await loadArticles();

let queue = allArticles;
if (args.year !== null) queue = queue.filter((a) => Number(a.published.slice(0, 4)) === args.year);
if (args.month !== null)
  queue = queue.filter((a) => Number(a.published.slice(5, 7)) === args.month);

const done = args.resume ? await doneIds(outDir) : new Set<string>();
queue = queue.filter((article) => args.force || !done.has(article.id));
queue = queue.slice(0, args.limit === Infinity ? undefined : args.limit);

if (args.idsFile !== null) {
  const wanted = new Set(
    (await readFile(path.resolve(args.idsFile), "utf8"))
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
  queue = queue.filter((article) => wanted.has(article.id));
  console.log(`--ids filter:       ${queue.length} of ${wanted.size} requested ids matched`);
}

console.log(`Articles total:     ${allArticles.length}`);
console.log(`Already translated: ${done.size}`);
console.log(`Queue:              ${queue.length}`);
if (queue.length === 0) {
  console.log("Nothing to do.");
  process.exit(0);
}

/* Batching by a rough token budget, as the archive harness did. */
const CHARS_PER_TOKEN = 3.4;
const BATCH_TOKEN_BUDGET = 9_000;
const batches: Article[][] = [];
let current: Article[] = [];
let currentChars = 0;
for (const article of queue) {
  const size = article.title_en.length + article.content_en.length;
  if (
    current.length >= args.batch ||
    (currentChars + size) / CHARS_PER_TOKEN > BATCH_TOKEN_BUDGET
  ) {
    if (current.length) batches.push(current);
    current = [];
    currentChars = 0;
  }
  current.push(article);
  currentChars += size;
}
if (current.length) batches.push(current);

console.log(
  `Batches:            ${batches.length} (≤${args.batch} articles, ~${BATCH_TOKEN_BUDGET} input tokens each)`,
);

const config = resolveModel(args);
if (!args.dryRun && (!config.baseUrl || !config.apiKey)) {
  console.error(
    `No model endpoint or API key. Set ${args.apiKeyEnv} (and CLOUDBASE_ENV_ID for the default endpoint), ` +
      "or pass --base-url and --api-key-env.",
  );
  process.exit(1);
}

if (args.dryRun) {
  for (const [index, batch] of batches.slice(0, 3).entries()) {
    const terms = glossaryFor(
      batch.map((article) => article.title_en + "\n" + article.content_en),
      glossary,
    );
    const abbreviations = abbreviationsIn(
      batch.map((article) => article.title_en + "\n" + article.content_en),
      glossary,
    );
    console.log(
      `\nbatch ${index + 1}: ${batch.length} articles, ${Object.keys(terms).length} glossary terms, ${new Set(abbreviations.map((a) => a.abbreviation)).size} abbreviations`,
    );
    console.log(`  articles: ${batch.map((article) => article.published).join(", ")}`);
    console.log(
      `  terms: ${Object.keys(terms).slice(0, 12).join(", ")}${Object.keys(terms).length > 12 ? " …" : ""}`,
    );
  }

  const first = batches[0];
  const items: BatchItem[] = first.map((article) => ({
    article,
    spans: findProtectedSpans(article.content_en, glossary.lookup),
  }));
  const terms = glossaryFor(
    first.map((article) => article.title_en + "\n" + article.content_en),
    glossary,
  );
  const abbreviations = abbreviationsIn(
    first.map((article) => article.title_en + "\n" + article.content_en),
    glossary,
  );
  const preview = `${systemPrompt}${coreBlock(glossary)}\n\n--- USER ---\n${userPrompt(items, terms, abbreviations, new Map())}`;
  await mkdir(outDir, { recursive: true });
  const previewFile = path.join(outDir, "dry-run-batch-1.txt");
  await writeFile(previewFile, preview, "utf8");
  console.log(`\nFirst batch prompt: ${previewFile}`);
  process.exit(0);
}

/* ------------------------------------------------------------------- run -- */

const failures: FailureRecord[] = [];
const rejects: RejectRecord[] = [];
const succeeded = new Set<string>();
const started = Date.now();
let translated = 0;
let totalPrompt = 0;
let totalCompletion = 0;
let totalCached = 0;

for (const [batchIndex, batch] of batches.entries()) {
  const items: BatchItem[] = batch.map((article) => ({
    article,
    spans: findProtectedSpans(article.content_en, glossary.lookup),
  }));
  const terms = glossaryFor(
    batch.map((article) => article.title_en + "\n" + article.content_en),
    glossary,
  );
  const abbreviations = abbreviationsIn(
    batch.map((article) => article.title_en + "\n" + article.content_en),
    glossary,
  );

  let pending = items;
  const retries = new Map<string, RetryDraft>();
  let accepted = false;

  for (let attempt = 1; attempt <= args.attempts && !accepted; attempt++) {
    const messages = [
      { role: "system" as const, content: `${systemPrompt}${coreBlock(glossary)}` },
      { role: "user" as const, content: userPrompt(pending, terms, abbreviations, retries) },
    ];

    let reply: string;
    try {
      const response = await callModel(config, messages);
      reply = response.raw;
      if (response.usage) {
        totalPrompt += response.usage.promptTokens;
        totalCompletion += response.usage.completionTokens;
        totalCached += response.usage.cachedTokens;
      }
    } catch (err) {
      if (err instanceof FatalError) {
        console.error(`\nFatal: ${err.message}`);
        console.error("Stopping — credentials or quota problem.");
        await saveRecords(outDir, []);
        process.exit(1);
      }
      console.error(`  batch ${batchIndex + 1} attempt ${attempt}: ${(err as Error).message}`);
      continue;
    }

    let entries: BatchReplyEntry[];
    try {
      entries = parseReply(reply);
    } catch (err) {
      console.error(`  batch ${batchIndex + 1} attempt ${attempt}: ${(err as Error).message}`);
      continue;
    }

    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const next: BatchItem[] = [];
    const records: TranslatedRecord[] = [];

    for (const item of pending) {
      const entry = byId.get(item.article.id);
      if (!entry) {
        const hint = "article absent from reply";
        retries.set(item.article.id, {
          title: "",
          content: "",
          hint: `- missing: ${hint}`,
        });
        next.push(item);
        continue;
      }

      // Frontier's numeric easter-egg titles ("5-70", "-76-118") are wordless by
      // design. There is no Chinese to produce for them, so the title is copied
      // verbatim rather than sent to the model.
      const titleZh = /\p{L}/u.test(item.article.title_en) ? entry.title : item.article.title_en;

      const report = runArchiveGates({
        source: item.article.content_en,
        translation: entry.content,
        sourceTitle: item.article.title_en,
        translationTitle: titleZh,
        glossary,
        suppliedTerms: terms,
        spans: item.spans,
      });

      if (!report.passed) {
        retries.set(item.article.id, {
          title: titleZh,
          content: entry.content,
          hint: failureHint(report.outcomes),
        });
        next.push(item);
        continue;
      }

      records.push({
        id: item.article.id,
        url: item.article.url,
        published: item.article.published,
        title_en: item.article.title_en,
        title_zh: titleZh,
        content_en_chars: item.article.content_en.length,
        content_zh: entry.content,
        glossary_used: terms,
        protected_spans: item.spans.map((span) => span.text),
        model: config.model,
        attempts: attempt,
        translated_at: new Date().toISOString(),
        gates: report.outcomes.map((outcome) => ({
          gate: outcome.gate,
          passed: outcome.passed,
          detail: outcome.detail,
          advisory: outcome.advisory,
        })),
      });
    }

    if (records.length) {
      await saveRecords(outDir, records);
      for (const record of records) succeeded.add(record.id);
      translated += records.length;
    }

    if (next.length === 0) {
      accepted = true;
      console.log(
        `[batch ${batchIndex + 1}/${batches.length}] ${items.length} articles ok (attempt ${attempt})`,
      );
      break;
    }

    const blocking = next.flatMap((item) => {
      const entry = byId.get(item.article.id);
      if (!entry) return [];
      const report = runArchiveGates({
        source: item.article.content_en,
        translation: entry.content,
        sourceTitle: item.article.title_en,
        translationTitle: entry.title,
        glossary,
        suppliedTerms: terms,
        spans: item.spans,
      });
      return report.blocking.filter((outcome) => !outcome.passed);
    });
    console.warn(
      `  batch ${batchIndex + 1} attempt ${attempt}: ${next.length}/${pending.length} failed gates` +
        (blocking.length ? ` (${blocking.map((o) => o.gate).join(", ")})` : ""),
    );

    if (attempt < args.attempts) {
      pending = next;
      continue;
    }

    // Exhausted. Archive the rejected drafts and record the failures.
    for (const item of next) {
      const entry = byId.get(item.article.id);
      const report = entry
        ? runArchiveGates({
            source: item.article.content_en,
            translation: entry.content,
            sourceTitle: item.article.title_en,
            translationTitle: entry.title,
            glossary,
            suppliedTerms: terms,
            spans: item.spans,
          })
        : null;
      const failed = report?.blocking.filter((outcome) => !outcome.passed) ?? [
        { gate: "missing", passed: false, detail: "article absent from reply" },
      ];
      rejects.push({
        id: item.article.id,
        url: item.article.url,
        published: item.article.published,
        title_en: item.article.title_en,
        title_zh: entry?.title ?? null,
        content_en: item.article.content_en,
        content_zh: entry?.content ?? null,
        char_ratio: entry
          ? +(entry.content.length / item.article.content_en.length).toFixed(3)
          : null,
        failed_gates: failed.map((outcome) => ({
          gate: outcome.gate,
          detail: outcome.detail ?? null,
        })),
        at: new Date().toISOString(),
      });
      failures.push({
        id: item.article.id,
        url: item.article.url,
        published: item.article.published,
        error: failed.map((outcome) => `${outcome.gate}: ${outcome.detail ?? "failed"}`).join("; "),
        gate: failed[0]?.gate,
        at: new Date().toISOString(),
      });
    }
  }

  if (pending.length && !accepted) {
    // The loop ended without a successful attempt; the failures were recorded
    // above. Keep the console honest about the batch.
    console.warn(`  batch ${batchIndex + 1}: ${pending.length} article(s) not translated`);
  }
}

await archiveRejects(outDir, rejects);
await saveFailures(outDir, failures, new Set([...done, ...succeeded]));

const secs = (Date.now() - started) / 1000;
console.log(`\nTranslated ${translated} article(s) in ${secs.toFixed(0)}s`);
console.log(
  `Tokens: ${totalPrompt.toLocaleString()} in (${totalCached.toLocaleString()} cached) / ${totalCompletion.toLocaleString()} out`,
);
console.log(`Failures this run: ${failures.length}`);
console.log(`Output: ${outDir}/<year>/<month>.json`);
if (failures.length) process.exitCode = 1;
