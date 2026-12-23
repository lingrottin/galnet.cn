/**
 * Turn a Chinese paragraph into HTML with glossary terms marked.
 *
 * The output is built here rather than in the .astro template because the
 * escaping and the offset math have to happen together: matches carry offsets
 * into the *raw* string, so any escaping done before the slices are cut would
 * shift them and mark the wrong characters.
 */
import type { Match } from "./glossary.ts";

/** HTML-escape, applied to every slice of source text before it is emitted. */
export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Wrap each match in an annotation span.
 *
 * `data-en` carries the English for the tooltip. It is escaped as an attribute,
 * so a term like Pilots’ Federation cannot break out of it.
 *
 * The span is a <span>, not an <abbr>: <abbr> already means "abbreviation" to
 * assistive technology, and most of these are full names. `tabindex` makes it
 * focusable so a keyboard user can reach the tooltip, and the tooltip itself is
 * shown by CSS on hover or focus (see style.css) rather than by script — which
 * keeps it working with JavaScript disabled and on the first paint.
 *
 * `matches` must be sorted and non-overlapping; findTerms guarantees both.
 */
export function annotate(text: string, matches: Match[], from = 0, to = text.length): string {
  let out = "";
  let cursor = 0;

  for (const m of matches) {
    if (m.start < from || m.end > to) continue;
    if (m.start < cursor) continue;

    out += esc(text.slice(cursor, m.start));
    const tooltip = esc(m.tooltip ?? m.en);
    out += `<span class="term" tabindex="0" data-en="${tooltip}" data-zh="${esc(m.zh)}">${esc(
      text.slice(m.start, m.end),
    )}</span>`;
    cursor = m.end;
  }

  out += esc(text.slice(cursor, to));
  return out;
}
