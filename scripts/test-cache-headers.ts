/**
 * Offline checks for the cache headers on stored objects.
 *
 * The storage API stores every object as `no-cache` unless the upload says
 * otherwise, and the metadata cannot be changed afterwards — the storage
 * gateway serves the metadata it cached from the object store. So a missing
 * header is not a runtime bug that shows up in a log; it is a silent,
 * permanent regression that makes every reader re-download the bytes.
 *
 * These checks read the upload code's own header construction, so they fail
 * if a new upload path is added without the header.
 */
import { IMMUTABLE_CACHE_CONTROL, storageUploadHeaders } from "../src/lib/config.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra = ""): void => {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name} ${extra}`);
  }
};

/** Whether the header tells a cache the bytes may be kept for a year. */
function isImmutable(header: string | undefined): boolean {
  return Boolean(header && header.includes("immutable") && header.includes("max-age=31536000"));
}

check(
  "the immutable header names a one-year lifetime",
  IMMUTABLE_CACHE_CONTROL === "public, max-age=31536000, immutable",
  IMMUTABLE_CACHE_CONTROL,
);

const image = storageUploadHeaders("image/webp");
check("an image upload carries a content type", image["Content-Type"] === "image/webp");
check("an image upload is immutable", isImmutable(image["Cache-Control"]), image["Cache-Control"]);
check(
  "an image upload is not no-cache",
  !image["Cache-Control"]?.includes("no-cache"),
  image["Cache-Control"],
);

const sitemap = storageUploadHeaders("text/plain; charset=utf-8", "public, max-age=300");
check(
  "a sitemap upload carries a content type",
  sitemap["Content-Type"] === "text/plain; charset=utf-8",
);
check(
  "a sitemap upload is cacheable but short-lived",
  sitemap["Cache-Control"] === "public, max-age=300" &&
    !sitemap["Cache-Control"].includes("no-cache"),
  sitemap["Cache-Control"],
);
check(
  "a sitemap upload is not immutable",
  !sitemap["Cache-Control"]?.includes("immutable"),
  sitemap["Cache-Control"],
);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
