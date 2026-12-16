/**
 * PostgreSQL access over the CloudBase gateway.
 *
 * Each call is one HTTP request to exec-pgsql and one SQL statement. The platform
 * allows several statements in one request only for a prepared statement, so
 * transactions are not used here; the write paths are idempotent/conditional.
 *
 * An API Key without a role runs as the read-only gateway role, so every call
 * explicitly asks for the application management role cloudbase_postgres.
 *
 * ## Why the reads are cached
 *
 * The instance bills by *active window*, not by query: any 5-minute window in
 * which the database is touched at all costs a fixed 0.5 CU, whether that
 * window saw one statement or five hundred. Measured on 2026-12-16, the
 * database served 926 gateway statements and roughly 250 page requests, yet
 * billed 17 windows — about 14 credits each, and 242 credits in total.
 *
 * That makes the cost of a page view "one window", not "one query". Three
 * concurrent statements in a single page view cost the same as one, because
 * they share the window. So merging statements does not reduce the bill; it
 * only reduces latency.
 *
 * What *does* reduce the bill is touching the database less often. The
 * archive changes only when the pipeline publishes an article — every three
 * or four days at Frontier's current pace — while the archive pages, the RSS
 * feed and the article count change far more often than that. Caching those
 * reads for a short window removes them from the bill entirely.
 *
 * The cache is per-process and in-memory. The function is a single instance,
 * so this is a shared cache, and it dies with the process, which is the right
 * lifetime for data that changes every few days.
 */
import { cloudbaseConfig } from "./config.ts";
import type { Db, Param, Row } from "./db.ts";

export type { Param, Row };

interface ExecError {
  code?: string;
  message?: string;
}

/**
 * The gateway's PostgreSQL client.
 *
 * One instance per process. The API Key comes from the environment, so this is
 * constructed lazily: importing this module in a context without credentials
 * (a unit test, a build) must not throw.
 */
export class PgDb implements Db {
  async query<T = Row>(text: string, params: Param[] = []): Promise<T[]> {
    const { gatewayBase, apiKey } = cloudbaseConfig();
    const body: Record<string, unknown> = { sql: text, role: "cloudbase_postgres" };
    if (params.length > 0) body.parameters = params;

    const res = await fetch(`${gatewayBase}/v1/rdb/exec-pgsql`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const raw = await res.text();
    if (!res.ok) {
      let message = raw.slice(0, 300);
      try {
        const parsed = JSON.parse(raw) as ExecError;
        if (parsed.code || parsed.message)
          message = `${parsed.code ?? res.status}: ${parsed.message ?? ""}`;
      } catch {
        // Keep the raw excerpt.
      }
      throw new Error(`PostgreSQL request failed (HTTP ${res.status}): ${message}`);
    }

    if (!raw) return [];
    const parsed = JSON.parse(raw) as T[] | ExecError;
    if (!Array.isArray(parsed)) {
      const err = parsed as ExecError;
      throw new Error(`PostgreSQL request failed: ${err.code ?? "error"}: ${err.message ?? ""}`);
    }
    return parsed;
  }
}

/**
 * The PostgreSQL client for the current process.
 *
 * A module-level singleton. The client is stateless — every call is an HTTP
 * request — so there is nothing to pool, but a single instance keeps the
 * import graph simple.
 *
 * The cache that sits in front of the reads lives in `store.ts`, so that both
 * backends share it and so that the reason for it is documented in one place.
 */
export const pg: Db = new PgDb();
