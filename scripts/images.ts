#!/usr/bin/env node
/**
 * Upload banner images to R2.
 *
 * Images are content-addressed: the filename *is* the SHA-256 of the bytes, so
 * the object for a given key can never change. That is what lets the reader
 * route serve them with `immutable` and never purge — and it is why this script
 * only ever adds, never overwrites.
 *
 *   node scripts/images.ts --src ../GalNet-crawl
 *
 * Uses `wrangler r2 object put` rather than the S3 API so it works with the
 * credentials the project already deploys with. 118 files is small enough that
 * process-per-file is fine.
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

const argOf = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};

const SRC = path.resolve(argOf("--src", "../GalNet-crawl"));
const BUCKET = argOf("--bucket", "galnet-images");
const dryRun = process.argv.includes("--dry-run");

// Default to the real bucket; `--local` seeds the miniflare R2 that `astro
// dev` reads, which is the same path a deploy uses, just a different store.
const local = process.argv.includes("--local");

async function main(): Promise<void> {
  const dir = path.join(SRC, "results/images");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".webp")).sort();

  console.log(`source: ${dir}`);
  console.log(`bucket: ${BUCKET} (${local ? "local" : "remote"})`);
  console.log(`files:  ${files.length}\n`);

  let uploaded = 0;
  let bytes = 0;

  for (const [i, file] of files.entries()) {
    // The key is the filename without extension: <sha256>.webp -> <sha256>.
    const key = file.replace(/\.webp$/, "");
    const full = path.join(dir, file);
    const size = (await stat(full)).size;
    bytes += size;

    if (dryRun) {
      console.log(`  [dry] ${key.slice(0, 12)}…  ${(size / 1024).toFixed(0)} KB`);
      continue;
    }

    // Content-addressed means the object is immutable; the cache header is set
    // on the way out by the reader route, not here, so R2 keeps the raw object.
    const args = [
      "r2",
      "object",
      "put",
      `${BUCKET}/${key}`,
      "--file",
      full,
      "--content-type",
      "image/webp",
    ];
    if (local) args.push("--local", "--persist-to", ".cloudflare/state");
    else args.push("--remote");

    await run("wrangler", args);

    uploaded++;
    if ((i + 1) % 20 === 0 || i === files.length - 1) {
      console.log(`  ${i + 1}/${files.length}`);
    }
  }

  console.log(`\nuploaded ${uploaded} object(s), ${(bytes / 1024 / 1024).toFixed(1)} MB`);
  console.log(`key format: <sha256>, matching articles.image_key`);
}

await main();
