/**
 * The database interface the site talks to.
 *
 * Two backends implement it:
 *
 *   - `pg.ts`       — CloudBase PostgreSQL, used in production. Every call is
 *                     one HTTP request to the gateway's `exec-pgsql` endpoint.
 *   - `sqlite.ts`   — a local file, used in development. `node:sqlite` is
 *                     built into Node 26, so there is nothing to install.
 *
 * Why a local SQLite at all: the PostgreSQL instance bills by *active window*,
 * not by query. A 5-minute window in which the database is touched at all
 * costs a fixed 0.5 CU, whether that window saw one query or five hundred.
 * Development is the worst case — a page reload, a hot-module reload and a
 * test run are each their own moment, spread over hours, so the dev loop
 * turns dozens of windows into a month's budget. Reading from a local file
 * makes the development loop free, and it also removes the network round trip
 * from every page render.
 *
 * The interface is deliberately narrow: one method that runs a statement and
 * returns rows. Everything above it is written once against the SQL subset
 * both engines share, so the site does not branch on backend.
 */

/**
 * A value that can be bound as a query parameter.
 *
 * An array is allowed because PostgreSQL's `ANY($1)` takes one: the API's
 * search filter binds a list of ids that way. The SQLite backend encodes such
 * a parameter as JSON, because `json_each` is what expands it there.
 */
export type Param = string | number | boolean | null | readonly (string | number)[];

/** A row, as the driver returned it. Column names are preserved verbatim. */
export type Row = Record<string, unknown>;

export interface Db {
  /**
   * Run one statement and return its rows.
   *
   * The statement may contain several `?` placeholders; `params` are bound to
   * them in order. An `INSERT ... RETURNING` returns the inserted rows; a
   * statement with no result set returns an empty array.
   */
  query<T = Row>(text: string, params?: Param[]): Promise<T[]>;

  /** Close the connection, if the backend holds one. */
  close?(): void;
}

/**
 * Run a statement and return its first row, or null.
 *
 * The null case is normal: `getArticle` on an unknown id is not an error, it
 * is a 404.
 */
export async function queryOne<T = Row>(
  db: Db,
  text: string,
  params: Param[] = [],
): Promise<T | null> {
  const rows = await db.query<T>(text, params);
  return rows[0] ?? null;
}
