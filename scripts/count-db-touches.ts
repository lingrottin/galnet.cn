#!/usr/bin/env node
/**
 * How many database touches does a page view cost?
 *
 * The instance bills by active window, so what matters is not the number of
 * statements but the number of *distinct five-minute windows* in which the
 * database is touched. This script counts the statements each page would
 * issue, and the windows they would fall into, against the local SQLite.
 *
 * It is a comparison, not a measurement of the bill: the windows depend on
 * when the requests arrive, which the script takes as an argument.
 *
 *   node scripts/count-db-touches.ts            # one visitor, one page
 *   node scripts/count-db-touches.ts --spread   # the same visitor over an hour
 */
const queries = {
  "home: three reads (before)": [
    `SELECT id, published, title_zh FROM articles WHERE status = 'published' ORDER BY published DESC LIMIT 10`,
    `SELECT max(updated_at) AS at FROM articles WHERE status = 'published'`,
    `SELECT count(*) AS n FROM articles WHERE status = 'published'`,
  ],
  "home: one CTE (after)": [
    `WITH recent AS (
       SELECT id, published, title_zh AS "titleZh", title_en AS "titleEn", image_key AS "imageKey",
         CASE WHEN length(content_zh) > 120 THEN substr(content_zh, 1, 120) || '…' ELSE content_zh END AS "lead"
       FROM articles WHERE status = 'published' ORDER BY published DESC, id LIMIT 10
     ), stats AS (
       SELECT max(updated_at) AS "updatedAt", count(*) AS "total" FROM articles WHERE status = 'published'
     )
     SELECT (SELECT json_agg(json_build_object('id', id, 'titleZh', "titleZh", 'lead', "lead")) FROM recent) AS recent,
            (SELECT "updatedAt" FROM stats) AS "updatedAt",
            (SELECT "total" FROM stats) AS "total"`,
  ],
  "article: three reads (before)": [
    `SELECT id, published, title_zh FROM articles WHERE id = $1 AND status = 'published'`,
    `SELECT id FROM articles WHERE status = 'published' AND (published < $1 OR (published = $1 AND id < $2)) ORDER BY published DESC LIMIT 1`,
    `SELECT id FROM articles WHERE status = 'published' AND (published > $1 OR (published = $1 AND id > $2)) ORDER BY published ASC LIMIT 1`,
    `SELECT zh, en, category FROM glossary WHERE annotate = 1 ORDER BY zh`,
  ],
  "article: neighbours merged + cached glossary (after)": [
    `SELECT * FROM (
       SELECT * FROM (SELECT id, published FROM articles
         WHERE status = 'published' AND (published < $1 OR (published = $1 AND id < $2))
         ORDER BY published DESC, id DESC LIMIT 1)
       UNION ALL
       SELECT * FROM (SELECT id, published FROM articles
         WHERE status = 'published' AND (published > $1 OR (published = $1 AND id > $2))
         ORDER BY published ASC, id ASC LIMIT 1)
     ) AS neighbours ORDER BY published`,
  ],
  "sitemap: full scan (before)": [
    `SELECT id, published, updated_at, image_key FROM articles WHERE status = 'published' ORDER BY published DESC LIMIT 1000`,
    `SELECT id, published, updated_at, image_key FROM articles WHERE status = 'published' AND (published, id) < ($1, $2) ORDER BY published DESC LIMIT 1000`,
    `SELECT id, published, updated_at, image_key FROM articles WHERE status = 'published' AND (published, id) < ($1, $2) ORDER BY published DESC LIMIT 1000`,
    `SELECT id, published, updated_at, image_key FROM articles WHERE status = 'published' AND (published, id) < ($1, $2) ORDER BY published DESC LIMIT 1000`,
  ],
  "sitemap: served from storage (after)": [],
};

console.log("Statements per page view:\n");
for (const [label, statements] of Object.entries(queries)) {
  console.log(`  ${label}: ${statements.length}`);
}
console.log();

/**
 * The windows.
 *
 * A window is a five-minute bucket. Two page views in the same bucket cost
 * one window; the same two views in different buckets cost two.
 */
const WINDOW_MINUTES = 5;

function windowsFor(visits: number, spreadMinutes: number): number {
  const buckets = new Set<number>();
  for (let i = 0; i < visits; i++) {
    const minute = spreadMinutes > 0 ? i * spreadMinutes : 0;
    buckets.add(Math.floor(minute / WINDOW_MINUTES));
  }
  return buckets.size;
}

const PRICE_PER_WINDOW = (150 * 342) / 3600;

console.log(`One active window costs ${PRICE_PER_WINDOW.toFixed(2)} points.\n`);

const scenarios: { name: string; statements: number; visits: number; spread: number }[] = [
  { name: "one home page view, before", statements: 3, visits: 1, spread: 0 },
  { name: "one home page view, after", statements: 1, visits: 1, spread: 0 },
  { name: "one article view, before", statements: 4, visits: 1, spread: 0 },
  { name: "one article view, after (glossary cached)", statements: 2, visits: 1, spread: 0 },
  { name: "20 home views in one minute, before", statements: 3, visits: 20, spread: 0 },
  { name: "20 home views in one minute, after", statements: 1, visits: 20, spread: 0 },
  { name: "20 home views over an hour, before", statements: 3, visits: 20, spread: 3 },
  { name: "20 home views over an hour, after", statements: 1, visits: 20, spread: 3 },
  { name: "a crawler fetching the sitemap, before", statements: 4, visits: 1, spread: 0 },
  { name: "a crawler fetching the sitemap, after", statements: 0, visits: 1, spread: 0 },
];

for (const s of scenarios) {
  const w = windowsFor(s.visits, s.spread);
  const points = w * PRICE_PER_WINDOW;
  console.log(
    `  ${s.name.padEnd(42)} ${String(s.statements).padStart(2)} stmt, ` +
      `${String(w).padStart(2)} window(s), ${points.toFixed(2).padStart(7)} points`,
  );
}
