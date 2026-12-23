#!/usr/bin/env node
/**
 * Exercise the site's queries against the real CloudBase PostgreSQL.
 *
 * The local SQLite backend and the PostgreSQL backend share the site's SQL,
 * with the dialect differences translated in `sqlite.ts`. That translation is
 * the risky part: a query can work on one engine and fail on the other, and
 * the local database has no PostgreSQL to compare against.
 *
 * So this runs the same statements against the cloud instance and prints what
 * came back, for the queries whose shape changed. It is a check, not a test
 * suite: it needs credentials and it touches the billed instance, so it is
 * run by hand rather than by `pnpm test`.
 *
 *   node --env-file=.env.cloudbase scripts/verify-queries.ts
 */
import { sql } from "../src/lib/store.ts";

interface Row {
  [key: string]: unknown;
}

const t = async (label: string, fn: () => Promise<unknown>) => {
  const started = Date.now();
  try {
    const value = await fn();
    const shown = typeof value === "string" ? value : JSON.stringify(value).slice(0, 220);
    console.log(`ok   ${label} (${Date.now() - started}ms): ${shown}`);
  } catch (err) {
    console.log(`FAIL ${label}: ${(err as Error).message}`);
  }
};

const SUMMARY = `id, published, title_zh AS "titleZh", title_en AS "titleEn", image_key AS "imageKey",
  CASE WHEN length(content_zh) > 120
       THEN substr(content_zh, 1, 120) || '…'
       ELSE content_zh END AS "lead"`;

await t("homeData", () =>
  sql<Row>(
    `WITH recent AS (
       SELECT ${SUMMARY} FROM articles
       WHERE status = 'published'
       ORDER BY published DESC, id
       LIMIT $1
     ), stats AS (
       SELECT max(updated_at) AS "updatedAt", count(*) AS "total"
       FROM articles WHERE status = 'published'
     )
     SELECT (SELECT json_agg(json_build_object(
               'id', id, 'published', published, 'titleZh', "titleZh", 'titleEn', "titleEn",
               'imageKey', "imageKey", 'lead', "lead"))
             FROM recent) AS recent,
            (SELECT "updatedAt" FROM stats) AS "updatedAt",
            (SELECT "total" FROM stats) AS "total"`,
    [3],
  ),
);

await t("neighbours", () =>
  sql<Row>(
    `SELECT * FROM (
       SELECT * FROM (SELECT ${SUMMARY} FROM articles
         WHERE status = 'published' AND (published < $1 OR (published = $1 AND id < $2))
         ORDER BY published DESC, id DESC LIMIT 1)
       UNION ALL
       SELECT * FROM (SELECT ${SUMMARY} FROM articles
         WHERE status = 'published' AND (published > $1 OR (published = $1 AND id > $2))
         ORDER BY published ASC, id ASC LIMIT 1)
     ) AS neighbours
     ORDER BY published`,
    ["3312-12-09", "pilots-federation-announces-overhaul-of-legal-system"],
  ),
);

await t("listMonths", () =>
  sql<Row>(
    `SELECT substr(published, 1, 4) AS "year", substr(published, 6, 2) AS "month",
            COUNT(*) AS "count"
     FROM articles WHERE status = 'published'
     GROUP BY substr(published, 1, 4), substr(published, 6, 2)
     ORDER BY "year" DESC, "month" DESC`,
  ),
);

await t("glossary", () =>
  sql<Row>(
    `SELECT r.zh_form AS zh, r.en_display AS en, c.category, c.description_zh AS description
     FROM glossary_reader_entries r
     JOIN glossary_concepts c ON c.id = r.concept_id
     WHERE r.mark_in_article = 1
     ORDER BY r.sort_order, r.zh_form`,
  ),
);

await t("count", () => sql<Row>(`SELECT count(*) AS "n" FROM articles WHERE status = 'published'`));

await t("api cursor filter", () =>
  sql<Row>(
    `SELECT id FROM articles WHERE status = 'published'
       AND (published < $1 OR (published = $2 AND id < $3))
     ORDER BY published DESC, id DESC LIMIT $4`,
    ["3312-01-02", "3312-01-02", "a-id", 3],
  ),
);
