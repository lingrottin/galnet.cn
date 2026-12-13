/**
 * Translation gates for the automated pipeline.
 *
 * Three checks only, and that number is a deliberate reduction. The archive
 * harness ran seven blocking gates plus two advisory ones; every one of them was
 * added to catch a specific failure seen in a rejected batch. But three of those
 * gates were structural judgements:
 *
 *   structure  — paragraph count within a ratio of the source
 *   title      — the title contains at least one Han character
 *   stray      — the output does not open with a wrapper sentence
 *
 * All three are about *form*, and on a single article arriving unannounced there
 * is no reviewer to look at a failure. A structural gate that fires wrongly does
 * not protect quality; it silently drops a correct article, and the pipeline has
 * no retry loop long enough to fix it. What is left are the three checks whose
 * wrong answer is invisible in fluent Chinese and whose right answer is knowable
 * from the source alone:
 *
 *   script        — did any prose actually get translated
 *   numbers       — did a quantity change
 *   designations  — did a galaxy designation get mangled
 *
 * Everything else is recorded and published with the article, so a reader can
 * see what the model did.
 */

import type { ProtectedSpan } from "./protect.ts";

export interface GateContext {
  source: string;
  translation: string;
  spans: ProtectedSpan[];
}

export interface GateOutcome {
  gate: string;
  passed: boolean;
  detail?: string;
}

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

export const GATES = [scriptCheck, numberCheck, designationCheck];

export interface GateReport {
  outcomes: GateOutcome[];
  /** True only when every gate passed. */
  passed: boolean;
}

export function runGates(ctx: GateContext): GateReport {
  const outcomes = GATES.map((gate) => {
    try {
      return gate(ctx);
    } catch (err) {
      return { gate: gate.name, passed: false, detail: `gate threw: ${(err as Error).message}` };
    }
  });
  return { outcomes, passed: outcomes.every((o) => o.passed) };
}

/** Human-readable retry hint, built from the failed gates only. */
export function failureHint(outcomes: GateOutcome[]): string {
  const failed = outcomes.filter((o) => !o.passed);
  if (!failed.length) return "";
  return [
    "Your previous translation failed these checks. Fix them and translate the whole article again.",
    ...failed.map((f) => `- ${f.gate}: ${f.detail ?? "failed"}`),
  ].join("\n");
}
