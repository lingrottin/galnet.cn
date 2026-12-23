#!/usr/bin/env node
/**
 * Check the glossary manifest before it is applied to either database.
 *
 * Exit code 0 with warnings is fine — a term with no Fandom page is a fact about
 * the wiki, not a bug. Exit code 1 means a table constraint or a lookup would
 * break, so `pnpm glossary:validate` is the gate before `glossary:apply`.
 */
import { loadGlossaryManifest, validateGlossaryManifest } from "../lib/glossary-manifest.ts";

const manifest = loadGlossaryManifest();
const { errors, warnings } = validateGlossaryManifest(manifest);

const { concepts } = manifest.concepts;
const translations = concepts.reduce((n, c) => n + c.translation_entries.length, 0);

console.log(
  `${concepts.length} concepts, ${translations} translation entries, ` +
    `${manifest.abbreviations.abbreviations.length} abbreviations, ` +
    `${concepts.filter((c) => c.mark_in_article).length} marked in articles`,
);

for (const w of warnings) console.warn(`warning: ${w}`);
for (const e of errors) console.error(`error: ${e}`);

if (errors.length) {
  console.error(`\n${errors.length} error(s), ${warnings.length} warning(s)`);
  process.exit(1);
}
console.log(`ok (${warnings.length} warning(s))`);
