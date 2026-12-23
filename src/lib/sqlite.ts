/**
 * The local SQLite backend, used in development.
 *
 * `node:sqlite` is built into Node 26, so this needs no dependency and no
 * running server: the file is opened in-process and every statement is a
 * local function call. That is the whole point — see `db.ts` for why the
 * development loop must not touch a billed database.
 *
 * The schema mirrors the PostgreSQL one, with two differences that matter:
 *
 *   - There is no `search_en` tsvector. English search uses an FTS5 table
 *     instead; `search.ts` asks the backend which query to run.
 *   - The Chinese search index is the old bigram FTS5 table, restored from
 *     the D1 era. `pg_bigm` has no SQLite equivalent, and an FTS5 bigram index
 *     gives the same "no dictionary, never misses a proper noun" property.
 *
 * The file is opened read-only-ish but writable, because the seed script
 * writes to it. Nothing in the request path writes.
 */
import { DatabaseSync } from "node:sqlite";
import type { Db, Param, Row } from "./db.ts";

/**
 * Translate PostgreSQL's `$1` placeholders to SQLite's positional form.
 *
 * Both engines can take positional parameters, but PostgreSQL needs `$1`,
 * `$2` while SQLite's `prepare().all()` takes `?1`, `?2`. The site writes one
 * style — PostgreSQL's, because that is what the gateway's `exec-pgsql`
 * speaks — and this file translates it to SQLite's.
 *
 * SQLite's numbered parameters are one-based, so the index is carried over
 * rather than renumbered. That keeps a repeated `$1` pointing at the same
 * parameter, which the API's cursor filter relies on: it binds the same
 * published date twice, once for the comparison and once for the equality
 * branch.
 *
 * The rewrite is textual and applies to the whole statement. The site's
 * queries do not put a literal `$` before a digit in a string, so the two
 * cannot be confused.
 */
/**
 * True for an array parameter.
 *
 * `Array.isArray` narrows a `readonly` array away, because its type guard
 * checks for a mutable array; this one checks the value instead.
 */
function isArray(value: unknown): value is readonly (string | number)[] {
  return Array.isArray(value);
}

export function toPositional(sql: string): string {
  return sql.replace(/\$(\d+)/g, (_match, index: string) => `?${index}`);
}

/**
 * Translate the SQL dialect differences.
 *
 * Both engines run the site's queries, so the differences are removed here
 * rather than in every query. Six matter:
 *
 *   - `ILIKE` is PostgreSQL's case-insensitive `LIKE`. SQLite's `LIKE` is
 *     already case-insensitive for ASCII, so the operator maps directly.
 *   - `::int` casts are PostgreSQL's type syntax. SQLite's `count(*)` and
 *     `substr()` already return the right JavaScript types.
 *   - `ANY($1)` takes an array parameter, which SQLite has no equivalent for;
 *     `json_each` does the same job.
 *   - `json_agg` is PostgreSQL's aggregate; SQLite spells it
 *     `json_group_array`.
 *   - `json_build_object` is PostgreSQL's constructor; SQLite spells it
 *     `json_object`.
 *   - `to_tsquery` and the `search_en` column have no SQLite equivalent; the
 *     search module asks for the right query per dialect instead of
 *     translating it.
 */
export function toSqliteDialect(sql: string): string {
  return (
    sql
      .replace(/\bILIKE\b/gi, "LIKE")
      .replace(/::\s*(?:int|integer|bigint|text)\b/gi, "")
      // `x = ANY($1)` means "x is one of the array's values", which SQLite
      // expresses as `x IN (SELECT ...)`. The `=` has to go with it: leaving
      // it behind produces `x = IN (...)`, which is a syntax error.
      //
      // The array parameter is bound as a JSON string, and `json_each` expands
      // it back into rows.
      .replace(/=\s*ANY\(\s*(\$\d+)\s*\)/gi, "IN (SELECT value FROM json_each($1))")
      .replace(/\bANY\(\s*(\$\d+)\s*\)/gi, "IN (SELECT value FROM json_each($1))")
      .replace(/\bjson_agg\b/gi, "json_group_array")
      .replace(/\bjson_build_object\b/gi, "json_object")
  );
}

export interface SqliteOptions {
  /** The database file. `:memory:` is accepted. */
  path: string;
  /** Open the file read-only. The request path wants this. */
  readonly?: boolean;
}

export class SqliteDb implements Db {
  private readonly db: DatabaseSync;

  constructor(options: SqliteOptions) {
    this.db = new DatabaseSync(options.path, {
      readOnly: options.readonly ?? false,
    });
    // WAL keeps a reader from blocking the seed script's writer, and the
    // busy timeout absorbs the moment when a write lands while a page render
    // holds a read transaction.
    if (!options.readonly) {
      this.db.exec("PRAGMA journal_mode = WAL");
    }
    this.db.exec("PRAGMA busy_timeout = 5000");
  }

  /** Run a statement that returns no rows. */
  exec(text: string): void {
    this.db.exec(text);
  }

  async query<T = Row>(text: string, params: Param[] = []): Promise<T[]> {
    const statement = this.db.prepare(toPositional(toSqliteDialect(text)));
    // SQLite's binding types are narrower than the site's `Param`: it takes
    // numbers, strings, bigints, buffers and null, but not booleans and not
    // arrays.
    //
    // Booleans are converted rather than rejected, so a future caller is not
    // surprised by a type error at the driver. Arrays are converted to JSON,
    // because the translation turns `= ANY($1)` into `json_each($1)` and
    // `json_each` reads a JSON string.
    const bound = params.map((p): string | number | null => {
      if (typeof p === "boolean") return p ? 1 : 0;
      if (isArray(p)) return JSON.stringify(p);
      return p;
    });
    const rows = statement.all(...bound) as T[];
    return rows;
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Open the local database, creating the schema if it is not there yet.
 *
 * Used by the seed script and by `pnpm dev` on a fresh checkout, so that
 * starting the dev server does not require a separate migration step.
 */
export function openLocalDb(path: string): SqliteDb {
  const db = new SqliteDb({ path });
  db.exec(LOCAL_SCHEMA);
  return db;
}

/**
 * The local schema.
 *
 * Kept in one place rather than in a migrations directory: the local file is a
 * disposable development artifact, not a deployed database. Its only job is to
 * hold a copy of the archive so that development never reads the cloud one.
 */
export const LOCAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS articles (
  id                TEXT PRIMARY KEY,
  url               TEXT NOT NULL UNIQUE,
  published         TEXT NOT NULL,
  title_en          TEXT NOT NULL,
  title_zh          TEXT,
  content_zh        TEXT,
  content_en        TEXT,
  content_en_chars  INTEGER NOT NULL DEFAULT 0,
  image_key         TEXT,
  status            TEXT NOT NULL DEFAULT 'pending',
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  model             TEXT,
  translated_at     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_articles_published ON articles(status, published DESC);
CREATE INDEX IF NOT EXISTS idx_articles_pending   ON articles(status, published)
  WHERE status IN ('pending','draft');

-- The legacy glossary, kept only so the seed script can copy the cloud table
-- before the cloud migration lands. The application reads the four tables below.
CREATE TABLE IF NOT EXISTS glossary (
  zh       TEXT PRIMARY KEY,
  en       TEXT NOT NULL,
  category TEXT NOT NULL,
  annotate INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_glossary_annotate ON glossary(annotate) WHERE annotate = 1;

-- The four-table glossary. See cloudbase/migrations/20261222110000_glossary_four_tables.sql.
CREATE TABLE IF NOT EXISTS glossary_concepts (
  id             TEXT PRIMARY KEY,
  category       TEXT NOT NULL,
  description_zh TEXT,
  fandom_url     TEXT
);

CREATE TABLE IF NOT EXISTS glossary_reader_entries (
  concept_id      TEXT NOT NULL REFERENCES glossary_concepts(id) ON DELETE CASCADE,
  zh_form         TEXT NOT NULL,
  en_display      TEXT NOT NULL,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  mark_in_article INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (concept_id, zh_form)
);
CREATE INDEX IF NOT EXISTS idx_glossary_reader_zh ON glossary_reader_entries(zh_form);

CREATE TABLE IF NOT EXISTS glossary_translation_entries (
  concept_id    TEXT NOT NULL REFERENCES glossary_concepts(id) ON DELETE CASCADE,
  source_en     TEXT NOT NULL,
  target_zh     TEXT NOT NULL,
  matching_rule TEXT NOT NULL DEFAULT 'exact',
  context_note  TEXT,
  PRIMARY KEY (concept_id, source_en)
);
CREATE INDEX IF NOT EXISTS idx_glossary_translation_source
  ON glossary_translation_entries(source_en);

CREATE TABLE IF NOT EXISTS glossary_abbreviations (
  abbreviation TEXT NOT NULL,
  expansion_en TEXT NOT NULL,
  expansion_zh TEXT NOT NULL,
  concept_id   TEXT REFERENCES glossary_concepts(id) ON DELETE SET NULL,
  context_note TEXT,
  sort_order   INTEGER NOT NULL DEFAULT 100,
  PRIMARY KEY (abbreviation, expansion_en)
);
CREATE INDEX IF NOT EXISTS idx_glossary_abbreviation ON glossary_abbreviations(abbreviation);

-- The Chinese index, bigram-encoded. See the note in segment.ts: FTS5's own
-- tokenizers cannot index Chinese without a dictionary, and this archive is
-- mostly place names, so it needs a dictionary-free encoding.
CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
  id UNINDEXED,
  title_seg,
  body_seg,
  tokenize='unicode61'
);

-- The English index over the originals.
CREATE VIRTUAL TABLE IF NOT EXISTS en_fts USING fts5(
  id UNINDEXED,
  title_en,
  body_en,
  tokenize='unicode61'
);
`;
