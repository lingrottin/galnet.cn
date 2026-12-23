#!/usr/bin/env node
/**
 * Put a space between Chinese characters and Latin letters or digits in the
 * glossary descriptions.
 *
 * The translation prompt asks for this spacing, but the model does not always
 * follow it. This is a deterministic pass over `glossary/descriptions.json`;
 * `pnpm glossary:build` then injects the corrected text into the manifest.
 *
 * Usage:
 *   node scripts/glossary-space.ts           # rewrite descriptions.json
 *   node scripts/glossary-space.ts --check   # fail if any adjacency remains
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hasHanLatinAdjacency, spaceHanLatin } from "../lib/text.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const DESCRIPTIONS_PATH = path.join(ROOT, "glossary/descriptions.json");
const check = process.argv.includes("--check");

const descriptions = JSON.parse(readFileSync(DESCRIPTIONS_PATH, "utf8")) as Record<string, string>;

const spaced: Record<string, string> = {};
let changed = 0;
let inserted = 0;
for (const [id, text] of Object.entries(descriptions)) {
  const next = spaceHanLatin(text);
  if (next !== text) {
    changed += 1;
    inserted += (next.match(/ /g)?.length ?? 0) - (text.match(/ /g)?.length ?? 0);
  }
  spaced[id] = next;
}

if (check) {
  const remaining = Object.entries(spaced).filter(([, text]) => hasHanLatinAdjacency(text));
  if (remaining.length > 0) {
    console.error(`still adjacent: ${remaining.length}`);
    for (const [id] of remaining.slice(0, 10)) console.error(`  ${id}`);
    process.exit(1);
  }
  console.log(`ok: no Han-Latin adjacency in ${Object.keys(spaced).length} descriptions`);
} else {
  writeFileSync(DESCRIPTIONS_PATH, `${JSON.stringify(spaced, null, 2)}\n`);
  console.log(`spaced ${changed}/${Object.keys(spaced).length} descriptions (+${inserted} spaces)`);
}
