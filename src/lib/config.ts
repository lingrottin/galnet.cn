/**
 * Runtime configuration.
 *
 * Read from process.env at request time. In CloudBase these are function
 * environment variables; locally they come from the env file passed to the
 * dev command. The API Key is server-only and must never reach the browser.
 */
export interface CloudBaseConfig {
  envId: string;
  apiKey: string;
  gatewayBase: string;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

export function cloudbaseConfig(): CloudBaseConfig {
  const envId = required("CLOUDBASE_ENV_ID");
  const apiKey = required("CLOUDBASE_API_KEY");
  return {
    envId,
    apiKey,
    gatewayBase: `https://${envId}.api.tcloudbasegateway.com`,
  };
}

/** The public origin that serves PG storage objects. */
export const IMAGE_BUCKET = "galnet-images";

/**
 * The cache header for a stored object.
 *
 * Objects in `galnet-images` are content-addressed: the name is the SHA-256 of
 * the bytes, so an object for a given name can never change. That makes
 * `immutable` a statement about the content, not a guess about how often it
 * changes — a changed image is a new name, and therefore a new URL.
 *
 * This header has to be set **on upload**. CloudBase's storage API defaults
 * every object to `cache-control: no-cache`, which means the browser and the
 * edge revalidate the object on every single request: the bytes are
 * re-downloaded in full (a conditional request returns 200, not 304), and
 * every view of every article pays for the transfer again. With `immutable`,
 * the edge serves the bytes from its own cache and a conditional request
 * returns 304 with no body.
 *
 * Measured on 2026-12-17: with `no-cache` a revalidated request returned 200
 * and the full 19,990 bytes; with this header it returned 304 and zero bytes.
 */
export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

/**
 * The headers for a storage upload.
 *
 * Every object in CloudBase storage is stored with `cache-control: no-cache`
 * unless the upload says otherwise, so this header is what turns an object
 * into something a browser and the edge can keep. It has to be sent on the
 * PUT: the metadata cannot be changed afterwards, because the storage gateway
 * serves the metadata it cached from the object store.
 */
export function storageUploadHeaders(
  contentType: string,
  cacheControl: string = IMMUTABLE_CACHE_CONTROL,
): Record<string, string> {
  return { "Content-Type": contentType, "Cache-Control": cacheControl };
}

/**
 * The backup site, which serves the same content-addressed banners.
 *
 * `pnpm dev` reads the local SQLite and loads no env file, so there is no
 * environment id to build the storage URL from. The backup domain is a frozen
 * snapshot of this archive and its `/img/<key>` route serves the same keys, so
 * redirecting there keeps local pages complete without giving the dev process
 * cloud credentials. An article published after cutover has no image there —
 * a dev-only cosmetic gap, since production always has `CLOUDBASE_ENV_ID`.
 */
const DEV_IMAGE_BASE = "https://galnet.enita.cn";

export function imagePublicUrl(key: string): string {
  const envId = process.env.CLOUDBASE_ENV_ID;
  if (!envId) return `${DEV_IMAGE_BASE}/img/${key}`;
  return `https://${envId}.storage.tcloudbase.com/${IMAGE_BUCKET}/${key}`;
}

/** CloudBase's managed AI group, OpenAI-compatible chat completions. */
export function cloudbaseAiBase(): string {
  return (
    process.env.CLOUDBASE_AI_URL ||
    `${cloudbaseConfig().gatewayBase}/v1/ai/cloudbase/chat/completions`
  );
}

export function defaultTranslateModel(): string {
  return process.env.TRANSLATE_MODEL || "hy4-flash";
}
