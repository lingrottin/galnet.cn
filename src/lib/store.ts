/**
 * The database the site reads from, and the cache in front of it.
 *
 * Two backends, chosen once per process:
 *
 *   - PostgreSQL, in production. Reached through the CloudBase gateway.
 *   - A local SQLite file, in development. `node:sqlite` is built into
 *     Node 26, so it needs no server and no dependency.
 *
 * The choice is made by the presence of credentials, not by an environment
 * flag that could be forgotten: a development checkout has no API Key, and
 * production always has one. See `db.ts` for why development must not touch
 * the billed instance.
 *
 * ## The cache
 *
 * The PostgreSQL instance bills by *active window*: a 5-minute window in which
 * the database is touched at all costs a fixed 0.5 CU, whether that window saw
 * one statement or a thousand. On 2026-12-16 the database served 926 gateway
 * statements and about 250 page requests, and was billed for 17 windows.
 *
 * So the cost of a page view is "one window", not "one query" — and three
 * statements in one page view cost the same as one, because they share the
 * window. Merging statements therefore saves latency, not credits.
 *
 * What saves credits is not touching the database at all. The archive changes
 * when the pipeline publishes, which Frontier does every three or four days;
 * the archive index, the month list and the counters change no more often.
 * Caching those reads collapses a burst of traffic into a single read, and
 * leaves the database idle — and an idle window is free.
 */
import { pg } from "./pg.ts";
import { SqliteDb, openLocalDb } from "./sqlite.ts";
import type { Db, Param, Row } from "./db.ts";

export type { Db, Param, Row };

/** Which SQL dialect the running backend speaks. */
export type Dialect = "postgres" | "sqlite";

/** The local database file, relative to the project root. */
const LOCAL_DB_PATH = "data/galnet.sqlite";

let backend: Db | null = null;
let backendDialect: Dialect | null = null;

/**
 * The backend for this process.
 *
 * Constructed once. The SQLite handle is a file connection, so it is cached;
 * the PostgreSQL client is stateless but the cache in front of it is not, so
 * it is cached too.
 *
 * The choice is explicit where it can be, and safe by default where it
 * cannot:
 *
 *   - `GALNET_DB=sqlite` — always the local file. This is what `pnpm dev`
 *     does, and it is the default when there are no credentials.
 *   - `GALNET_DB=cloudbase` — always the cloud instance, even without
 *     credentials (which will then fail loudly).
 *   - unset — the cloud instance if the credentials are present, the local
 *     file otherwise.
 *
 * The default matters: a development checkout that happens to have a
 * `.env.cloudbase` lying around would otherwise read the billed database on
 * every page render, which is the failure this whole arrangement exists to
 * prevent.
 */
export function db(): Db {
  if (backend) return backend;

  const preference = process.env.GALNET_DB?.toLowerCase();
  const hasCloudbase = Boolean(process.env.CLOUDBASE_ENV_ID && process.env.CLOUDBASE_API_KEY);

  const useCloudbase = preference === "cloudbase" || (preference !== "sqlite" && hasCloudbase);

  if (useCloudbase) {
    backend = pg;
    backendDialect = "postgres";
  } else {
    backend = openLocalDb(LOCAL_DB_PATH);
    backendDialect = "sqlite";
  }
  return backend;
}

/** The dialect of the running backend. */
export function dialect(): Dialect {
  db();
  return backendDialect!;
}

/**
 * Run a statement.
 *
 * Placeholders are written PostgreSQL-style (`$1`, `$2`) because that is what
 * the gateway's `exec-pgsql` speaks, and because the PostgreSQL queries
 * already used that form. The SQLite backend rewrites them.
 */
export function sql<T = Row>(text: string, params: Param[] = []): Promise<T[]> {
  return db().query<T>(text, params);
}

/** Run a statement and take its first row. */
export async function sqlOne<T = Row>(text: string, params: Param[] = []): Promise<T | null> {
  const rows = await sql<T>(text, params);
  return rows[0] ?? null;
}

/**
 * A short-lived cache in front of the reads.
 *
 * The lifetime is seconds, not minutes. The goal is to collapse a burst — a
 * crawler walking the archive, a reader clicking through ten articles — into
 * one read, not to serve a stale archive. Since the data it holds changes
 * only every few days, even a short lifetime is invisible to a reader.
 */
class ReadCache {
  private readonly entries = new Map<string, { at: number; value: unknown }>();

  async remember<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    const now = Date.now();
    if (hit && now - hit.at < TTL_MS) return hit.value as T;

    const value = await load();
    this.entries.set(key, { at: now, value });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * The cache lifetime.
 *
 * Long enough to collapse a burst, short enough that a newly published
 * article appears without a redeploy.
 */
const TTL_MS = 30_000;

const cache = new ReadCache();

/**
 * Run a read through the cache.
 *
 * The key must describe the query and its parameters completely: two
 * different reads that share a key would serve each other's rows.
 */
export function cachedSql<T = Row>(key: string, text: string, params: Param[] = []): Promise<T[]> {
  return cache.remember(key, () => sql<T>(text, params));
}

/** Run a read through the cache and take its first row. */
export async function cachedSqlOne<T = Row>(
  key: string,
  text: string,
  params: Param[] = [],
): Promise<T | null> {
  const rows = await cachedSql<T>(key, text, params);
  return rows[0] ?? null;
}

/**
 * Drop the cached reads.
 *
 * The pipeline calls this after it publishes, so the next request sees the
 * new article instead of waiting out the TTL.
 */
export function invalidateCaches(): void {
  cache.clear();
}

/**
 * Open the local database directly, bypassing the backend choice.
 *
 * The seed script uses this to write to the file the dev server reads.
 */
export function openLocal(path: string = LOCAL_DB_PATH): SqliteDb {
  return openLocalDb(path);
}
