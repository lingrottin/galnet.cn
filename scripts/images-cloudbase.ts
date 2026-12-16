#!/usr/bin/env node
/**
 * Upload banner images to CloudBase PG storage.
 *
 * Images are content-addressed: the filename is the SHA-256 of the bytes, so
 * an object for a given key never changes and the reader route can serve it
 * `immutable`. Upload is an upsert, so a repeated run is harmless.
 *
 *   node --env-file=.env.cloudbase scripts/images-cloudbase.ts --src ../GalNet-crawl
 *
 * ## The cache header
 *
 * Every object is uploaded with `Cache-Control: public, max-age=31536000,
 * immutable`. CloudBase's storage API defaults objects to `no-cache`, which
 * makes every reader re-download the whole banner: a conditional request
 * comes back 200 with the full body instead of 304 with none. Since the key
 * is the SHA-256 of the bytes, the content behind a name can never change, so
 * the header is a statement about the content rather than a guess about how
 * often it changes.
 *
 * Objects uploaded before this header existed are stored as `no-cache`, and
 * the metadata cannot be changed in place — the storage gateway serves the
 * metadata it cached from the object store, so a database update does not
 * reach the edge. They have to be re-uploaded. `--verify` reports how many
 * objects still carry the wrong header.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const envId = process.env.CLOUDBASE_ENV_ID;
const apiKey = process.env.CLOUDBASE_API_KEY;
if (!envId || !apiKey) throw new Error("CLOUDBASE_ENV_ID and CLOUDBASE_API_KEY are required");
const base = `https://${envId}.api.tcloudbasegateway.com/v1/storages/object/galnet-images`;
const publicBase = `https://${envId}.storage.tcloudbase.com/galnet-images`;

const argOf = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};
const has = (name: string): boolean => process.argv.includes(name);

const CACHE_CONTROL = "public, max-age=31536000, immutable";

/**
 * Check the cache header of every object, without uploading anything.
 *
 * Reads the object list from the database and asks the storage domain for
 * each object's headers. A HEAD request is enough: the header is on the
 * response, and no bytes are transferred.
 */
async function verify(keys: string[]): Promise<void> {
  let ok = 0;
  const bad: string[] = [];
  for (const key of keys) {
    const res = await fetch(`${publicBase}/${key}`, { method: "HEAD" });
    const header = res.headers.get("cache-control") ?? "";
    if (header.includes("immutable")) ok++;
    else bad.push(key);
  }
  console.log(`immutable: ${ok}/${keys.length}`);
  if (bad.length) {
    console.log(`still no-cache: ${bad.length}`);
    for (const key of bad.slice(0, 10)) console.log(`  ${key}`);
    if (bad.length > 10) console.log(`  ... and ${bad.length - 10} more`);
  }
}

const SRC = path.resolve(argOf("--src", "../GalNet-crawl"));
const dir = path.join(SRC, "results/images");
const files = (await readdir(dir)).filter((f) => f.endsWith(".webp")).sort();
console.log(`source: ${dir}\nfiles:  ${files.length}`);

const keys = files.map((f) => f.replace(/\.webp$/, ""));

if (has("--verify")) {
  await verify(keys);
  process.exit(0);
}

let uploaded = 0;
let bytes = 0;
for (const [i, file] of files.entries()) {
  const key = file.replace(/\.webp$/, "");
  const full = path.join(dir, file);
  const size = (await stat(full)).size;
  const body = await readFile(full);
  const res = await fetch(`${base}/${key}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "image/webp",
      "Cache-Control": CACHE_CONTROL,
    },
    body,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${key}: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  uploaded++;
  bytes += size;
  if ((i + 1) % 20 === 0 || i === files.length - 1) console.log(`  ${i + 1}/${files.length}`);
}
console.log(`\nuploaded ${uploaded} object(s), ${(bytes / 1024 / 1024).toFixed(1)} MB`);
