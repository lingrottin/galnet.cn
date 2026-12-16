/**
 * Translation: the model call and the prompt.
 *
 * Ported from the archive harness (`translate/run.ts`) rather than rewritten.
 * The prompt, the glossary-selection strategy and the gate logic were tuned
 * against 3,416 articles across eleven in-universe years, and re-deriving them
 * would mean re-discovering the same failures. What changed:
 *
 *   - one article per call, not a batch of eight. The pipeline handles an article
 *     every few days; batching exists to amortise a prompt prefix across a large
 *     queue, and there is no queue.
 *   - output goes to D1, not to per-month JSON files.
 *   - the model is CloudBase AI's `hy4-flash` (the same model as most of the
 *     archive), reached through the environment's own gateway. `reasoning_effort:
 *     "none"` is required: without it the thinking model burns most of its
 *     output budget on deliberation.
 *
 * Never enable streaming here. The pipeline reads the whole non-streamed
 * response; keep it that way.
 */

import { findProtectedSpans } from "./protect.ts";
import { failureHint, runGates, type GateOutcome } from "./gates.ts";
import { cloudbaseAiBase } from "../config.ts";
import { sql } from "../store.ts";

/**
 * CloudBase AI's managed `cloudbase` group speaks the OpenAI chat-completions
 * protocol. No vendor key is needed: the environment's own API key authenticates
 * the call and the token usage draws on the plan.
 */
const DEFAULT_MODEL = "hy4-flash";

export interface GlossaryTerm {
  term: string;
  zh: string;
  category: string;
  aliases: string[];
}

export interface Glossary {
  terms: GlossaryTerm[];
  lookup: Record<string, string>;
}

/**
 * Terms common enough that they belong in the system prompt: they appear in the
 * overwhelming majority of articles, so paying for them once is cheaper than
 * re-sending them with every request.
 */
const CORE_TERMS = [
  "Thargoid",
  "Thargoids",
  "GalNet",
  "Federation",
  "Empire",
  "Alliance",
  "Aegis",
  "Pilots Federation",
  "Commander",
  "starport",
  "Supercruise",
  "Frame Shift Drive",
  "Sol",
  "Colonia",
  "Powerplay",
  "Superpower",
  "community goal",
  "bounty",
  "credit",
];

/**
 * The reviewer's preferences, written as instructions rather than a list of
 * examples: a model follows a stated rule far more reliably than it infers one.
 */
const RULES = `You are translating the in-universe news service GalNet from Elite Dangerous (34th century) into Simplified Chinese for readers who play the game in English.

Translate faithfully and completely. Do not summarise, do not omit sentences, do not add commentary.

NAMING AND NUMERALS
1. Galaxy designations are NEVER translated, character for character, even when part of one is an ordinary word such as "Sector". Write "Pleiades Sector IR-W d1-55", "Col 285 Sector IX-T b3-3", "HIP 18843", "BD-02 4304" exactly as the source does.
2. Prefer semantic translation for proper nouns. Transliterate only when nothing sensible can be derived from the meaning.
3. Things that resist semantic translation — especially personal names and place names — are transliterated with the source in parentheses: 卡尔瓦坎（Calhuacan）. This applies even when the term is in the glossary, EXCEPT for names that are already Chinese-looking (Li Yong-Rui = 李永瑞).
4. Do not gloss names that read like handles or player names. Commanders are players; leave their names untranslated.
5. Glossary transliterations are NOT glossed with the source unless they are a person or a place. If the glossary says Aegis = 宙斯盾, write 宙斯盾, not 宙斯盾（Aegis）.
6. Source abbreviations become 中文全称（缩写）, e.g. 联邦情报局（FIA）. Do not invent an abbreviation the source does not use. If an abbreviation cannot be resolved from context and is not in the glossary, leave it as-is.
7. A product mark becomes the numeral first: "Krait Mk II" = II 型毒蛇级, not 毒蛇级 II.
8. Put a space between Chinese characters and Latin letters or digits: "II 型毒蛇级", "3308 年".

STYLE
- Ledger-style seriousness: this is a news wire, not marketing copy. Do not use exclamation marks the source lacks.
- Keep paragraph breaks exactly as the source has them.
- Numbers, dates, quantities and percentages must match the source.

OUTPUT
Return only the JSON object described in the user message. No markdown fences, no preamble.

Nothing may be left in English. If a word is not a designation, not an abbreviation the source leaves unresolved, and not a player handle, translate it. Blooming words such as "unchecked", "blight" or "outbreak" in a headline are ordinary English and must be translated.`;

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
}

class FatalError extends Error {}

export interface TranslateConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
}

export interface TranslateInput {
  url: string;
  title: string;
  content: string;
}

export interface TranslateResult {
  titleZh: string;
  contentZh: string;
  spans: string[];
  glossaryUsed: Record<string, string>;
  gates: GateOutcome[];
  attempts: number;
}

/** Longest-first so "Pilots Federation ALERT" wins over "Pilots Federation". */
function sortedKeys(glossary: Glossary): string[] {
  return Object.keys(glossary.lookup).sort((a, b) => b.length - a.length);
}

/**
 * Which glossary entries occur in a text.
 *
 * Sending all 283 entries every time costs context and, worse, invites the model
 * to force terms that are irrelevant: the median article matches 4 terms.
 */
function glossaryFor(texts: string[], glossary: Glossary): Record<string, string> {
  const keys = sortedKeys(glossary);
  const matched = new Set<string>();
  for (const text of texts) {
    const lower = text.toLowerCase();
    for (const key of keys) {
      if (key.length < 3) continue;
      if (/\s/.test(key)) {
        if (text.includes(key) || lower.includes(key.toLowerCase())) matched.add(key);
      } else if (/^[A-Za-z-]+$/.test(key)) {
        const re = new RegExp(`\\b${key.replace(/[-]/g, "\\-")}\\b`);
        if (re.test(text)) matched.add(key);
      } else if (text.includes(key)) {
        matched.add(key);
      }
    }
  }

  const out: Record<string, string> = {};
  for (const key of matched) {
    if (CORE_TERMS.includes(key)) continue;
    out[key] = glossary.lookup[key];
  }
  return out;
}

function coreTermLines(glossary: Glossary): string {
  const lines: string[] = [];
  for (const term of CORE_TERMS) {
    const zh = glossary.lookup[term];
    if (zh) lines.push(`${term} = ${zh}`);
  }
  return lines.join("\n");
}

function systemPrompt(glossary: Glossary): string {
  const core = coreTermLines(glossary);
  return `${RULES}

CORE GLOSSARY (always use these renderings; they occur in almost every article)
${core}`;
}

function userPrompt(input: TranslateInput, spans: string[], terms: Record<string, string>): string {
  const termBlock = Object.keys(terms).length
    ? `\nGLOSSARY FOR THIS ARTICLE (authoritative; use these exact renderings)\n${Object.entries(
        terms,
      )
        .map(([en, zh]) => `${en} = ${zh}`)
        .join("\n")}\n`
    : "";

  const keep = spans.length ? `\n<keep_verbatim>${spans.join(" | ")}</keep_verbatim>` : "";

  return `${termBlock}
Translate the article below into Simplified Chinese.

Return one JSON object, no prose:
{"title":"<translated title>","content":"<translated body>"}

Rules for this response:
- Keep the "\\n\\n" paragraph breaks inside content.
- <keep_verbatim> lists designations that must appear character for character in the
  Chinese text. It is metadata: never copy the tag, or the words around it, into
  your output.
- Translate the <title> line. The title is part of the article.

<article>
<title>${input.title}</title>
${keep}
${input.content}
</article>`;
}

async function callModel(
  config: Required<TranslateConfig>,
  messages: ChatMessage[],
  attempt = 0,
): Promise<{ raw: string; usage: Usage | null }> {
  /**
   * Two attempts, not four.
   *
   * The worst case is what matters in a Worker: 240s of wall clock per attempt,
   * so four attempts is sixteen minutes for one call, and the pipeline handles
   * two articles per invocation. A cron invocation that long is killed by the
   * platform, the article is reclaimed, and the same sixteen minutes are spent
   * again on the next pass — a loop that never publishes.
   *
   * Two attempts bounds a single call at eight minutes and still absorbs one
   * transient failure. Anything longer is better served by the next cron pass
   * than by holding the invocation open.
   */
  const maxAttempts = 2;
  try {
    const res = await fetch(config.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature: 0.3,
        /**
         * hy4-flash is thinking-capable and by default spends most of its
         * output budget on reasoning; both of these turn that off so the whole
         * budget goes to the translation. `enable_thinking` is what Qwen used;
         * `reasoning_effort` is what the CloudBase AI gateway honours.
         */
        enable_thinking: false,
        reasoning_effort: "none",
        max_tokens: 16_000,
        response_format: { type: "json_object" },
        // Deliberately not set: streaming. See the note at the top of this file.
        stream: false,
      }),
      // Shorter than the 240s the archive harness uses. A long article on
      // qwen3.8-flash finishes in well under two minutes; two minutes is the
      // point at which a hung connection is more likely than a slow one.
      signal: AbortSignal.timeout(150_000),
    });

    if (!res.ok) {
      const body = await res.text();
      if (res.status === 401 || res.status === 402 || res.status === 403) {
        throw new FatalError(`HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt + 1 < maxAttempts) {
        await sleep(Math.min(30_000, 1000 * 2 ** attempt));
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
      await sleep(Math.min(30_000, 1000 * 2 ** attempt));
      return callModel(config, messages, attempt + 1);
    }
    throw err;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Extract the JSON payload, tolerating fences and stray prose around it. */
function parseReply(raw: string): { title: string; content: string } {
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
  const o = parsed as Record<string, unknown>;
  if (typeof o.title !== "string" || typeof o.content !== "string") {
    throw new Error('response needs string "title" and "content"');
  }
  return { title: o.title, content: o.content };
}

/**
 * Translate one article, retrying while the blocking gates fail.
 *
 * The retry budget is three drafts, down from the archive harness's default of
 * three-per-batch: an article that fails the same gate three times has a problem
 * the prompt hint does not fix, and the pipeline has a whole day of slack before
 * a reader would see it. Returning `null` means the article is recorded as
 * rejected rather than published.
 */
export async function translateArticle(
  config: TranslateConfig,
  glossary: Glossary,
  input: TranslateInput,
): Promise<{ result: TranslateResult | null; outcomes: GateOutcome[]; usage: Usage }> {
  const resolved: Required<TranslateConfig> = {
    apiKey: config.apiKey,
    baseUrl: (config.baseUrl ?? cloudbaseAiBase()).replace(/\/+$/, ""),
    model: config.model ?? DEFAULT_MODEL,
  };

  const spans = findProtectedSpans(input.content, glossary.lookup);
  const spanTexts = spans.map((s) => s.text);
  const terms = glossaryFor([input.title + "\n" + input.content], glossary);

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt(glossary) },
    { role: "user", content: userPrompt(input, spanTexts, terms) },
  ];

  const usage: Usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  let outcomes: GateOutcome[] = [];
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { raw, usage: u } = await callModel(resolved, messages);
    if (u) {
      usage.promptTokens += u.promptTokens;
      usage.completionTokens += u.completionTokens;
      usage.cachedTokens += u.cachedTokens;
    }

    let reply: { title: string; content: string };
    try {
      reply = parseReply(raw);
    } catch (err) {
      if (attempt === maxAttempts) {
        outcomes = [{ gate: "format", passed: false, detail: (err as Error).message }];
        return { result: null, outcomes, usage };
      }
      messages.push({ role: "assistant", content: raw });
      messages.push({
        role: "user",
        content: "That was not valid JSON. Return the required JSON object only.",
      });
      continue;
    }

    const report = runGates({ source: input.content, translation: reply.content, spans });
    outcomes = report.outcomes;
    if (report.passed) {
      return {
        result: {
          titleZh: reply.title,
          contentZh: reply.content,
          spans: spanTexts,
          glossaryUsed: terms,
          gates: outcomes,
          attempts: attempt,
        },
        outcomes,
        usage,
      };
    }

    if (attempt < maxAttempts) {
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: failureHint(outcomes) });
    }
  }

  return { result: null, outcomes, usage };
}

/**
 * Load the glossary in the shape the translator expects.
 *
 * The table stores one row per Chinese rendering with its English forms as a
 * JSON array, because one rendering can come from several source forms
 * (塔族 ← Thargoid, Thargoids). The translator wants the inverse: every English
 * form, canonical or alias, mapped to the Chinese.
 */
export async function loadGlossary(): Promise<Glossary> {
  const results = await sql<{ zh: string; en: string; category: string }>(
    `SELECT zh, en, category FROM glossary`,
  );

  const terms: GlossaryTerm[] = [];
  const lookup: Record<string, string> = {};

  for (const row of results ?? []) {
    let forms: string[];
    try {
      forms = JSON.parse(row.en) as string[];
    } catch {
      continue;
    }
    if (!Array.isArray(forms) || forms.length === 0) continue;

    terms.push({
      term: forms[0]!,
      zh: row.zh,
      category: row.category,
      aliases: forms.slice(1),
    });
    for (const form of forms) lookup[form] = row.zh;
  }

  return { terms, lookup };
}
