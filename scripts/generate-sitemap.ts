#!/usr/bin/env node
/**
 * Generate the sitemap's data file.
 *
 * The pipeline does this whenever it publishes an article. This script is for
 * the other cases: a fresh environment, a hand-edited archive, or a file that
 * was lost.
 *
 *   node --env-file=.env.cloudbase scripts/generate-sitemap.ts   # cloud
 *   node scripts/generate-sitemap.ts --local                     # local file
 *
 * In cloud mode it reads the archive from the cloud database, so the file
 * always matches what the database holds — including edits made in the
 * console.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { buildSitemapEntries, publishSitemap } from "../src/lib/sitemap.ts";

const local = process.argv.includes("--local");

const entries = await buildSitemapEntries();
const lines = entries.split("\n").filter(Boolean);
const articles = lines.filter((l) => l.startsWith("A\t")).length;
const months = lines.filter((l) => l.startsWith("M\t")).length;

if (local) {
  const out = path.resolve("sitemap-articles.txt");
  writeFileSync(out, entries, "utf8");
  console.log(`wrote ${out}: ${articles} article(s), ${months} month page(s)`);
} else {
  await publishSitemap(entries);
  console.log(`uploaded: ${articles} article(s), ${months} month page(s)`);
}
