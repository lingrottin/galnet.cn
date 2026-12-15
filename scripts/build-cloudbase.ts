#!/usr/bin/env node
/**
 * Build the two CloudBase function directories under cloudbase-dist/.
 *
 *   node scripts/build-cloudbase.ts
 *
 * The web function is the Astro standalone server plus its client assets.
 * Runtime data libraries are bundled into the SSR chunks (see ssr.noExternal in
 * astro.config.mjs), so no node_modules is shipped.
 */
import { cp, mkdir, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const run = promisify(execFile);
const OUT = path.resolve("cloudbase-dist");

async function main(): Promise<void> {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  const web = path.join(OUT, "galnet-web");
  await mkdir(web, { recursive: true });
  await cp("dist/server", path.join(web, "dist/server"), { recursive: true });
  await cp("dist/client", path.join(web, "dist/client"), { recursive: true });
  await cp("cloudfunctions/galnet-web/package.json", path.join(web, "package.json"));
  await cp("cloudfunctions/galnet-web/scf_bootstrap", path.join(web, "scf_bootstrap"));
  await run("chmod", ["+x", path.join(web, "scf_bootstrap")]);

  // Pipeline: one bundled CJS file, no node_modules at runtime.
  const pipeline = path.join(OUT, "galnet-pipeline");
  await mkdir(pipeline, { recursive: true });
  await run("pnpm", [
    "exec",
    "esbuild",
    "cloudfunctions/galnet-pipeline/index.ts",
    "--bundle",
    "--platform=node",
    "--format=cjs",
    "--target=node24",
    "--outfile=" + path.join(pipeline, "index.js"),
  ]);
  await cp("cloudfunctions/galnet-pipeline/package.json", path.join(pipeline, "package.json"));

  console.log(`built ${web}`);
  console.log(`built ${pipeline}`);
}

await main();
