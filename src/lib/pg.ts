/**
 * PostgreSQL access over the CloudBase gateway.
 *
 * Each call is one HTTP request to exec-pgsql and one SQL statement. The platform
 * allows several statements in one request only for a prepared statement, so
 * transactions are not used here; the write paths are idempotent/conditional.
 *
 * An API Key without a role runs as the read-only gateway role, so every call
 * explicitly asks for the application management role cloudbase_postgres.
 */
import { cloudbaseConfig } from "./config.ts";

export type Param = string | number | boolean | null;

interface ExecError {
  code?: string;
  message?: string;
}

export async function sql<T>(text: string, params: Param[] = []): Promise<T[]> {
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

export async function sqlOne<T>(text: string, params: Param[] = []): Promise<T | null> {
  const rows = await sql<T>(text, params);
  return rows[0] ?? null;
}
