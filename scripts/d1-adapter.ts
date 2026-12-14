/**
 * A `D1Database` over `node:sqlite`.
 *
 * Only the surface the pipeline uses. Kept in its own module because both the
 * queue test and the end-to-end test need it, and because it is the piece that
 * makes this pipeline testable at all: D1 is SQLite, so testing the real queries
 * against the real corpus needs no Worker runtime.
 */
import type { DatabaseSync } from "node:sqlite";

export function D1Adapter(db: DatabaseSync): D1Database {
  const make = (sql: string, params: unknown[] = []): D1PreparedStatement =>
    ({
      bind: (...args: unknown[]) => make(sql, args),
      first: async <T>(col?: string) => {
        const row = db.prepare(sql).get(...(params as never[])) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        return (col ? row[col] : row) as T;
      },
      all: async <T>() => ({
        results: db.prepare(sql).all(...(params as never[])) as T[],
        success: true,
        meta: {},
      }),
      run: async () => {
        const info = db.prepare(sql).run(...(params as never[]));
        return { success: true, meta: { changes: Number(info.changes) } };
      },
      raw: async () => [],
    }) as unknown as D1PreparedStatement;

  return {
    prepare: (sql: string) => make(sql),
    batch: async (statements: D1PreparedStatement[]) => {
      const out = [];
      for (const st of statements) {
        out.push(await (st as unknown as { run: () => Promise<unknown> }).run());
      }
      return out;
    },
    exec: async (sql: string) => {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database;
}
