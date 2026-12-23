/**
 * Translation gates.
 *
 * Two modes, because the two runs have different failure costs:
 *
 *   PIPELINE_GATES — the three checks the live pipeline runs. A single article
 *                    arrives unannounced, there is no reviewer, and a wrong
 *                    structural failure silently drops a correct article. Only
 *                    the checks whose wrong answer is invisible in fluent
 *                    Chinese and whose right answer is knowable from the source
 *                    alone are kept:
 *
 *                      script        — did any prose actually get translated
 *                      numbers       — did a quantity change
 *                      designations  — did a galaxy designation get mangled
 *
 *   ARCHIVE_GATES  — the full set the archive harness ran: eight blocking checks
 *                    plus two advisory ones. The local re-translation harness
 *                    uses these. It has a reviewer, a rejects archive and the
 *                    ability to re-run an article, so a structural false
 *                    positive is recoverable; and the failure it exists to catch
 *                    — the model summarising the article — is invisible to the
 *                    other gates.
 *
 * Advisory gates are recorded but never fail an article. Their whitelists can
 * never be complete, and discarding a correct translation after burning the
 * retry budget costs more than a missed note.
 */

import type { ProtectedSpan } from "./protect.ts";

export interface GateContext {
  source: string;
  translation: string;
  spans: ProtectedSpan[];
  /** Present for the archive gates; the pipeline does not need a title. */
  sourceTitle?: string;
  translationTitle?: string;
  /**
   * The glossary, for the advisory and abbreviation gates.
   *
   * `abbreviations` is carried by the archive harness only. The live pipeline
   * does not read it, so the abbreviation gate is a no-op there.
   */
  glossary?: {
    lookup: Record<string, string>;
    abbreviations?: Record<
      string,
      { abbreviation: string; expansionEn?: string; expansionZh: string }[]
    >;
  };
  /** Terms supplied for this article or batch, for the advisory gates. */
  suppliedTerms?: Record<string, string>;
}

export interface GateOutcome {
  gate: string;
  passed: boolean;
  detail?: string;
  /**
   * True when this outcome only reports. A failing advisory gate is a note, not
   * a reason to retry or reject.
   */
  advisory?: boolean;
}

export type Gate = (ctx: GateContext) => GateOutcome;

/**
 * Scale words that legitimately fold into a numeral ("4 million" -> 400 万).
 */
const SCALE: Record<string, number> = {
  hundred: 100,
  thousand: 1e3,
  million: 1e6,
  billion: 1e9,
  万: 1e4,
  亿: 1e8,
  千: 1e3,
  百: 100,
};

/**
 * Chinese writes small counts as characters: "1 carrier" -> "一艘航母".
 * Deliberately limited to 1-10 and characters with no other common meaning; a
 * wider mapping would make "一百" satisfy a source "1" and hide real omissions.
 */
const CN_SMALL: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

/**
 * Numbers must survive translation.
 *
 * Comparison is by VALUE, not by text, because "4 million credits" legitimately
 * becomes "400 万信用点" — the digits change while the quantity does not.
 * Each source number is scaled so 400 万, 4,000,000 and "4 million" agree.
 */
function numberCheck(ctx: GateContext): GateOutcome {
  const stripSpans = (text: string): string => {
    let out = text;
    for (const span of ctx.spans) out = out.split(span.text).join(" ");
    return out;
  };

  const collect = (text: string): Set<number> => {
    const values = new Set<number>();
    // Group 1 is the number, group 2 the optional scale word. Getting these
    // backwards once made every article's number set {0}, which quietly turned
    // this gate into a no-op — the kind of bug a gate can never report on itself.
    //
    // The ordinal suffix is consumed rather than left behind: a trailing \b
    // cannot match between "20," and "000th", so "20,000th" parsed as "20,".
    for (const m of text.matchAll(
      /\b(\d[\d,]*(?:\.\d+)?)(?:st|nd|rd|th)?\b(?:\s*(hundred|thousand|million|billion|万|亿|千|百))?/gi,
    )) {
      const num = Number((m[1] ?? "").replace(/,/g, ""));
      if (!Number.isFinite(num)) continue;
      const mult = SCALE[(m[2] ?? "").trim().toLowerCase()] ?? 1;
      values.add(num * mult);
    }
    return values;
  };

  const srcValues = collect(stripSpans(ctx.source));
  const dstValues = collect(stripSpans(ctx.translation));
  for (const ch of stripSpans(ctx.translation)) {
    const v = CN_SMALL[ch];
    if (v !== undefined) dstValues.add(v);
  }

  const missing: string[] = [];
  for (const value of srcValues) {
    if (!dstValues.has(value)) missing.push(String(value));
  }
  if (missing.length) {
    return {
      gate: "numbers",
      passed: false,
      detail: `missing/changed: ${missing.slice(0, 8).join(", ")}`,
    };
  }
  return { gate: "numbers", passed: true };
}

/** Every protected designation must appear verbatim. */
function designationCheck(ctx: GateContext): GateOutcome {
  const missing: string[] = [];
  for (const span of ctx.spans) {
    if (!ctx.translation.includes(span.text)) missing.push(span.text);
  }
  if (missing.length) {
    return {
      gate: "designations",
      passed: false,
      detail: `${missing.length} missing, e.g. ${missing.slice(0, 5).join(" | ")}`,
    };
  }
  return { gate: "designations", passed: true };
}

/**
 * The model must actually translate, not echo the source back.
 *
 * Categorical, not proportional. The archive harness tried a Chinese-share
 * threshold twice (35%, then 10%) and both rejected legitimate articles: GalNet
 * genuinely does contain bodies that are a sentence of prose followed by two
 * hundred Latin starport names. No cutoff on the Chinese share can separate
 * "translated the frame, kept the names" from "did not translate at all".
 *
 * What remains is the one unambiguous signal: a body long enough to contain
 * prose yet containing no Chinese at all was not translated.
 */
function scriptCheck(ctx: GateContext): GateOutcome {
  // An article with no body (a store announcement, a headline-only notice) can
  // only be translated to an empty body. Demanding Chinese here asks the model
  // to invent text, and it correctly refuses every time.
  if (ctx.source.trim().length === 0) {
    return { gate: "script", passed: ctx.translation.trim().length === 0 };
  }
  if (ctx.translation.replace(/\s/g, "").length === 0) {
    return { gate: "script", passed: false, detail: "empty output" };
  }
  const cjk = (ctx.translation.match(/[\u3400-\u9fff]/g) ?? []).length;
  if (ctx.source.length >= 200 && cjk === 0) {
    return {
      gate: "script",
      passed: false,
      detail: "no Chinese characters at all (source echoed)",
    };
  }
  return { gate: "script", passed: true };
}

/**
 * Paragraph structure must survive: a body with N paragraphs must not collapse
 * into a single block. This is the check that catches "the model summarised it".
 */
function structureCheck(ctx: GateContext): GateOutcome {
  const count = (s: string): number => s.split(/\n\s*\n/).filter((p) => p.trim().length > 0).length;
  const src = count(ctx.source);
  const dst = count(ctx.translation);
  if (src <= 1) return { gate: "structure", passed: true };
  // Allow modest merging, refuse wholesale collapse.
  if (dst < Math.ceil(src * 0.6)) {
    return { gate: "structure", passed: false, detail: `${dst} paragraph(s) vs ${src} in source` };
  }
  if (dst > src + Math.ceil(src * 0.5) + 2) {
    return {
      gate: "structure",
      passed: false,
      detail: `${dst} paragraph(s) vs ${src} in source (over-split)`,
    };
  }
  return { gate: "structure", passed: true };
}

/**
 * Empty or whitespace-only titles are a failure, not a pass.
 *
 * A few GalNet articles carry Frontier's numeric easter-egg titles — "5-70",
 * "-76-118" — which are wordless by design. They have no Chinese to produce, so
 * the title must be the source verbatim. Requiring Chinese there used to reject
 * real articles.
 */
function titleCheck(ctx: GateContext): GateOutcome {
  const source = (ctx.sourceTitle ?? "").trim();
  if (!source) return { gate: "title", passed: true };

  const title = (ctx.translationTitle ?? "").trim();
  if (!title) return { gate: "title", passed: false, detail: "empty title" };

  if (!/\p{L}/u.test(source)) {
    return title === source
      ? { gate: "title", passed: true }
      : { gate: "title", passed: false, detail: `wordless title must be verbatim: ${title}` };
  }

  const cjk = (title.match(/[\u3400-\u9FFF]/g) ?? []).length;
  if (cjk === 0) return { gate: "title", passed: false, detail: "title has no Chinese" };
  return { gate: "title", passed: true };
}

/**
 * An abbreviation the source spells out must be introduced in the Chinese as
 * "中文全称（ABBREVIATION）" at its first appearance.
 *
 * The expansion is the only place the meaning is written down. Without it a
 * reader meets a bare "NMLA" and nothing on the page explains it, so this is a
 * blocking gate rather than a style preference. Only abbreviations the glossary
 * can resolve are checked: one with no expansion is correct to leave alone.
 */
function abbreviationCheck(ctx: GateContext): GateOutcome {
  const table = ctx.glossary?.abbreviations;
  if (!table) return { gate: "abbreviation", passed: true };

  const missing: string[] = [];
  for (const [abbr, candidates] of Object.entries(table)) {
    const escaped = abbr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // A plural ("SRVs") is the same abbreviation. The optional suffix
    // keeps this check and the prompt matcher in agreement.
    if (!new RegExp(`\\b${escaped}(?:s|es)?\\b`).test(ctx.source)) continue;

    const introduced = candidates.some((candidate) => {
      const zh = candidate.expansionZh.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`${zh}[（(]${escaped}[）)]`).test(ctx.translation);
    });
    if (!introduced) missing.push(abbr);
  }

  if (missing.length) {
    return {
      gate: "abbreviation",
      passed: false,
      detail: `first appearance must be 中文全称（缩写）: ${missing.join(", ")}`,
    };
  }
  return { gate: "abbreviation", passed: true };
}

/**
 * The model must not wrap the translation in scaffolding.
 *
 * Deliberately narrow. "Here are this week's major stories." is a real GalNet
 * opening line, and its correct Chinese rendering begins 以下是 — so matching
 * opening phrases as preambles rejected a whole class of legitimate articles.
 * Only structure the source never has is safe to reject here.
 */
function strayTextCheck(ctx: GateContext): GateOutcome {
  const bad: string[] = [];
  const text = ctx.translation.trim();
  if (text.startsWith("```")) bad.push("markdown fence");
  // A wrapper that names the deliverable in third person is never source prose.
  if (/^(?:译文|Translation|Chinese translation)\s*[:：]/.test(text)) bad.push("preamble");
  if (/(?:^|\n)\s*(?:译注|译者注|Note:|Translator)/.test(text)) bad.push("translator note");
  if (bad.length) return { gate: "stray", passed: false, detail: bad.join(", ") };
  return { gate: "stray", passed: true };
}

/**
 * Rule 1: a space between Chinese characters and Latin letters or digits.
 *
 * Digits are included because the prompt says so: "3308 年", "第 3 轮". Protected
 * designations are skipped, so "HIP 18843" is not affected.
 */
function spacingCheck(ctx: GateContext): GateOutcome {
  const violations: string[] = [];
  for (const m of ctx.translation.matchAll(
    /[\u3400-\u9FFF][A-Za-z0-9]|[A-Za-z0-9][\u3400-\u9FFF]/g,
  )) {
    const idx = m.index ?? 0;
    const near = ctx.translation.slice(Math.max(0, idx - 40), idx + 40);
    if (ctx.spans.some((s) => near.includes(s.text))) continue;
    violations.push(m[0]);
    if (violations.length >= 6) break;
  }
  if (violations.length) {
    return { gate: "spacing", passed: false, detail: violations.join(" ") };
  }
  return { gate: "spacing", passed: true };
}

/**
 * Rule 6: a transliterated name carries its source in parentheses only at its
 * first appearance, and never in the title.
 *
 * The check keys on the source text inside the parentheses, not on the Chinese
 * term before it. Chinese has no word boundaries, so isolating the term from
 * the translation alone is guesswork; the source name is unambiguous. If the
 * same source name is glossed twice, the second gloss is a repeat.
 */
function parentheticalCheck(ctx: GateContext): GateOutcome {
  // Rule 6: the title never carries a source gloss.
  if (parentheticalGlosses(ctx.translationTitle ?? "").length > 0) {
    return {
      gate: "parenthetical",
      passed: false,
      detail: "title contains a source gloss",
    };
  }

  const seen = new Set<string>();
  const repeats: string[] = [];
  for (const gloss of parentheticalGlosses(ctx.translation)) {
    const key = gloss.trim().replace(/\s+/g, " ").toLowerCase();
    if (!key) continue;
    if (seen.has(key)) {
      repeats.push(`（${gloss.trim()}）`);
      if (repeats.length >= 5) break;
    } else {
      seen.add(key);
    }
  }
  if (repeats.length) {
    return {
      gate: "parenthetical",
      passed: false,
      detail: `source gloss repeated: ${repeats.join(" | ")}`,
    };
  }
  return { gate: "parenthetical", passed: true };
}

/** Contents of every parenthetical that contains at least one Latin letter. */
function parentheticalGlosses(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[（([［]([^（）()[\]［］]*[A-Za-z][^（）()[\]［］]*)[）)\]］]/g)) {
    out.push(m[1] ?? "");
  }
  return out;
}

/**
 * Glossary adherence — ADVISORY, never blocking.
 *
 * The glossary is a reference, not a rulebook. A supplied term may legitimately
 * not appear in its assigned form when the context shifts: "FSS" is itself
 * recorded as 联邦安全局/全光谱扫描（按上下文而定）, "Vice President" is not
 * 总统, and a word like "Salvation" is a movement in one article and ordinary
 * English in the next. Hard-failing those retried forever on a translation that
 * was already correct, so this only reports.
 */
function glossaryAdvisory(ctx: GateContext): GateOutcome {
  const unused: string[] = [];
  for (const [en, zh] of Object.entries(ctx.suppliedTerms ?? {})) {
    if (!zh) continue;
    if (!ctx.source.includes(en)) continue;
    if (ctx.translation.includes(zh)) continue;
    unused.push(`${en} → ${zh}`);
  }
  if (unused.length) {
    return {
      gate: "glossary-advisory",
      passed: false,
      detail: `not used (context may justify): ${unused.slice(0, 5).join(", ")}`,
    };
  }
  return { gate: "glossary-advisory", passed: true };
}

/**
 * Untranslated English left in the body.
 *
 * The model sometimes leaves a whole word or phrase untranslated ("unchecked 蔓延").
 * But Chinese academic style here requires transliteration + parenthetical source
 * — "杜里乌斯（Durius）" — which is correct, not a leftover. So the check removes
 * every legitimate Latin run before looking for violations:
 *   1. parenthetical glosses at any nesting level
 *   2. protected designations (HIP 110620, Pleiades Sector IR-W d1-55)
 *   3. glossary terms supplied for this article
 *   4. hull marks and known Latin tokens (Mk II, SCO, CR)
 * Whatever Latin remains is untranslated prose.
 *
 * ADVISORY. This check depends on a whitelist that can never be complete — an
 * in-universe brand, a quoted English title, or a gloss written with unusual
 * brackets all read as violations. The model is capable enough that a genuine
 * missed translation is rare, while a false positive would discard a correct
 * article after burning the whole retry budget. So it informs; it does not gate.
 */
function leftoverEnglishCheck(ctx: GateContext): GateOutcome {
  let body = ctx.translation;

  // 1. Parenthetical glosses: （...）/ (...) / ［...］, innermost first.
  for (let i = 0; i < 5; i++) {
    const before = body;
    body = body.replace(/[（([［][^（()）[\]［］]*[)）\]］]/g, " ");
    if (body === before) break;
  }

  // 2-4. Legitimate Latin: designations, glossary entries, ships, marks.
  //
  // Removed as whole tokens, not substrings: replacing "Vesperian" inside
  // "Vesperian Nectar" (a source substring of a Chinese rendering) used to leave
  // a dangling "esper-M" that then read as untranslated English.
  const legit: string[] = [];
  for (const span of ctx.spans) legit.push(span.text);
  for (const en of Object.keys(ctx.suppliedTerms ?? {})) legit.push(en);
  // Every glossary term whose Chinese rendering is itself Latin: GalNet = GalNet,
  // and unresolved abbreviations like NMLA = NMLA. Those are correct to leave in
  // Latin, so they must never read as untranslated prose.
  for (const [en, zh] of Object.entries(ctx.glossary?.lookup ?? {})) {
    if (en === zh) legit.push(en);
  }
  legit.push(
    "Mk",
    "I",
    "II",
    "III",
    "IV",
    "V",
    "VI",
    "VII",
    "VIII",
    "IX",
    "X",
    "SCO",
    "FSD",
    "CR",
    "SRV",
    "AX",
    // Catalogue prefixes: they travel with their number, so a bare
    // prefix is legitimate when the rest of the designation is present.
    "HIP",
    "LHS",
    "LTT",
    "HR",
    "HD",
    "BD",
    "CD",
    "CPD",
    "Gliese",
    "GJ",
    "Sector",
    "IC",
    "NGC",
  );
  legit.sort((a, b) => b.length - a.length);
  for (const token of legit) {
    if (token.length < 2 && !/^[IVX]+$/.test(token)) continue;
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    body = body.replace(new RegExp(`(?<![A-Za-z])${escaped}(?![A-Za-z])`, "g"), " ");
  }

  // What Latin is left?
  //
  // Note: \b does not work here. Inside Chinese text, "颇 interesting 的" has no
  // word boundary between 颇 and "i" as JS defines it, so the match silently
  // fails and untranslated words slip through. Use explicit lookarounds against
  // Latin letters instead.
  const violations: string[] = [];
  const latinRun =
    /(?<![A-Za-z])[A-Za-z][A-Za-z'’-]{2,}(?:[ ][A-Za-z][A-Za-z'’-]{2,})*(?![A-Za-z])/g;
  for (const m of body.matchAll(latinRun)) {
    violations.push(m[0]);
    if (violations.length >= 5) break;
  }
  if (violations.length) {
    return { gate: "leftover-english", passed: false, detail: violations.join(" | ") };
  }
  return { gate: "leftover-english", passed: true };
}

/**
 * The live pipeline's three gates. See the file header for why this is the
 * reduced set.
 */
export const PIPELINE_GATES: Gate[] = [scriptCheck, numberCheck, designationCheck];

/**
 * The archive harness's full set: eight blocking checks plus two advisory ones.
 */
export const ARCHIVE_GATES: Gate[] = [
  scriptCheck,
  strayTextCheck,
  titleCheck,
  numberCheck,
  designationCheck,
  structureCheck,
  spacingCheck,
  parentheticalCheck,
  abbreviationCheck,
];

export const ARCHIVE_ADVISORY_GATES: Gate[] = [glossaryAdvisory, leftoverEnglishCheck];

/** Backward-compatible alias: the pipeline's three gates. */
export const GATES = PIPELINE_GATES;

export interface GateReport {
  /** All outcomes, blocking first, for storage. */
  outcomes: GateOutcome[];
  blocking: GateOutcome[];
  advisory: GateOutcome[];
  /** True only when every blocking gate passed. */
  passed: boolean;
}

/**
 * Run a set of blocking gates plus optional advisory ones.
 *
 * The default is the pipeline's three gates, so existing callers keep their
 * behaviour. The archive harness passes `ARCHIVE_GATES` and
 * `ARCHIVE_ADVISORY_GATES`.
 */
export function runGates(
  ctx: GateContext,
  gates: Gate[] = PIPELINE_GATES,
  advisory: Gate[] = [],
): GateReport {
  const run = (gate: Gate): GateOutcome => {
    try {
      return gate(ctx);
    } catch (err) {
      return { gate: gate.name, passed: false, detail: `gate threw: ${(err as Error).message}` };
    }
  };
  const blocking = gates.map(run);
  const advisoryOutcomes = advisory.map((gate) => ({ ...run(gate), advisory: true }));
  return {
    outcomes: [...blocking, ...advisoryOutcomes],
    blocking,
    advisory: advisoryOutcomes,
    passed: blocking.every((o) => o.passed),
  };
}

/** The full archive gate set: eight blocking checks plus two advisory ones. */
export function runArchiveGates(ctx: GateContext): GateReport {
  return runGates(ctx, ARCHIVE_GATES, ARCHIVE_ADVISORY_GATES);
}

/** Human-readable retry hint, built from the failed blocking gates only. */
export function failureHint(outcomes: GateOutcome[]): string {
  const failed = outcomes.filter((o) => !o.passed && !o.advisory);
  if (!failed.length) return "";
  return [
    "Your previous translation failed these checks. Fix them and translate the whole article again.",
    ...failed.map((f) => `- ${f.gate}: ${f.detail ?? "failed"}`),
  ].join("\n");
}
