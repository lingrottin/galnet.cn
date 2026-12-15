/**
 * Event-function entry for the update pipeline.
 *
 * Built by esbuild into a single CommonJS file (see scripts/build-cloudbase.ts).
 * The timer trigger and a manual invocation both just run one pass; a thrown
 * error would mark the invocation failed and nothing retries it, so errors are
 * logged and summarized instead.
 */
import { runPipeline, summarize } from "../../src/lib/pipeline/index.ts";

export async function main(event: unknown): Promise<unknown> {
  try {
    console.info(`pipeline event: ${JSON.stringify(event ?? {}).slice(0, 200)}`);
    const report = await runPipeline();
    console.info(summarize(report));
    return report;
  } catch (err) {
    console.error(`pipeline failed: ${(err as Error).message}`);
    return { error: (err as Error).message };
  }
}
