#!/usr/bin/env node
/**
 * Upload banner images to CloudBase PG storage.
 *
 * Images are content-addressed: the filename is the SHA-256 of the bytes, so
 * an object for a given key never changes and the reader route can serve it
 * `immutable`. Upload is an upsert, so a repeated run is harmless.
 *
 *   node --env-file=.env.cloudbase scripts/images-cloudbase.ts --src ../GalNet-crawl
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const envId = process.env.CLOUDBASE_ENV_ID;
const apiKey = process.env.CLOUDBASE_API_KEY;
if (!envId || !apiKey) throw new Error("CLOUDBASE_ENV_ID and CLOUDBASE_API_KEY are required");
const base = `https://${envId}.api.tcloudbasegateway.com/v1/storages/object/galnet-images`;

const argOf = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};
const SRC = path.resolve(argOf("--src", "../GalNet-crawl"));
const dir = path.join(SRC, "results/images");
const files = (await readdir(dir)).filter((f) => f.endsWith(".webp")).sort();
console.log(`source: ${dir}\nfiles:  ${files.length}`);

let uploaded = 0;
let bytes = 0;
for (const [i, file] of files.entries()) {
  const key = file.replace(/\.webp$/, "");
  const full = path.join(dir, file);
  const size = (await stat(full)).size;
  const body = await readFile(full);
  const res = await fetch(`${base}/${key}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "image/webp" },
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
