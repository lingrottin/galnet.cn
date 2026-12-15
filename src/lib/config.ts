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

export function imagePublicUrl(key: string): string {
  const envId = required("CLOUDBASE_ENV_ID");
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
