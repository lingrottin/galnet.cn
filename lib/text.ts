/**
 * Chinese text conventions shared by the glossary and the site.
 *
 * A space goes between a Han character and a Latin letter or digit: "3307 年",
 * "PA912 行政机器人". The translation prompt asks the model for this, but the
 * model does not always follow it, so `scripts/glossary-space.ts` applies the
 * rule deterministically to text the model produced.
 */
const HAN = "\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF";
const LATIN = "A-Za-z0-9";

const HAN_THEN_LATIN = new RegExp(`([${HAN}])([${LATIN}])`, "gu");
const LATIN_THEN_HAN = new RegExp(`([${LATIN}])([${HAN}])`, "gu");
const ADJACENCY = new RegExp(`[${HAN}][${LATIN}]|[${LATIN}][${HAN}]`, "u");

/** Insert the missing spaces; idempotent. */
export function spaceHanLatin(text: string): string {
  return text.replace(HAN_THEN_LATIN, "$1 $2").replace(LATIN_THEN_HAN, "$1 $2");
}

/** True when a Han character still touches a Latin letter or digit. */
export function hasHanLatinAdjacency(text: string): boolean {
  return ADJACENCY.test(text);
}
