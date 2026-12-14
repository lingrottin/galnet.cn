/**
 * End-to-end test of the queue, against a throwaway D1 database.
 *
 * The point is not to test SQLite. It is to test the three things that only go
 * wrong once the pieces are assembled: the claim/reclaim state machine, the FTS
 * row and the base row staying in step, and the enqueue being idempotent for
 * articles that are already in the archive.
 *
 * D1 is SQLite, so the real queries can run against a real database under plain
 * Node — no Worker runtime, no account, a couple of seconds.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { D1Adapter } from "./d1-adapter.ts";

const db = new DatabaseSync(":memory:");
for (const file of [
  "migrations/0001_init.sql",
  "migrations/0002_content_en.sql",
  "migrations/0003_glossary.sql",
]) {
  db.exec(readFileSync(file, "utf8"));
}
const D1 = D1Adapter(db);

const { enqueue, claimNext, publish, reject, release, reclaimStale, newestPublished } =
  await import("../src/lib/pipeline/db.ts");

/// A status count, from the table itself: `stats` was removed from db.ts once it
// turned out nothing called it, but the tests still need the same numbers.
const stats = async (db: D1Database) => {
  const { results } = await db
    .prepare(`SELECT status, count(*) AS n FROM articles GROUP BY status`)
    .all<{ status: string; n: number }>();
  const out = { pending: 0, translating: 0, published: 0, rejected: 0 };
  for (const r of results ?? []) if (r.status in out) out[r.status as keyof typeof out] = r.n;
  return out;
};

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra = ""): void => {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name} ${extra}`);
  }
};

console.log("enqueue");
const first = await enqueue(D1, [
  {
    url: "https://www.elitedangerous.com/news/galnet/alpha",
    title: "Alpha",
    published: "3312-12-10",
  },
  {
    url: "https://www.elitedangerous.com/news/galnet/beta",
    title: "Beta",
    published: "3312-12-11",
  },
]);
check("two rows inserted", first === 2, `got ${first}`);
const again = await enqueue(D1, [
  {
    url: "https://www.elitedangerous.com/news/galnet/alpha",
    title: "Alpha",
    published: "3312-12-10",
  },
]);
check("re-enqueue is a no-op", again === 0, `got ${again}`);

check("newest is beta", (await newestPublished(D1)) === "3312-12-11");

console.log("claim");
const c1 = await claimNext(D1);
check("claims newest first", c1?.published === "3312-12-11", `got ${c1?.published}`);
check("attempts counted", c1?.attempts === 1, `got ${c1?.attempts}`);
const c2 = await claimNext(D1);
check("claims the next one", c2?.published === "3312-12-10", `got ${c2?.published}`);
check("queue now empty", (await claimNext(D1)) === null);
check("translating count", (await stats(D1)).translating === 2, JSON.stringify(await stats(D1)));

console.log("reclaim");
check("fresh claims are not stale", (await reclaimStale(D1)) === 0);
db.prepare(
  `UPDATE articles SET updated_at = '2000-01-01T00:00:00.000Z' WHERE status = 'translating'`,
).run();
check("stale claims are reclaimed", (await reclaimStale(D1)) === 2, `${await reclaimStale(D1)}`);

console.log("publish + FTS");
const claimed = await claimNext(D1);
await D1.prepare(
  `UPDATE articles SET content_en = 'Body text.', content_en_chars = 10 WHERE id = ?`,
)
  .bind(claimed!.id)
  .run();
await publish(D1, claimed!.id, {
  titleZh: "标题",
  contentZh: "正文内容。",
  model: "test-model",
  gates: [{ gate: "script", passed: true }],
});
const ftsCount = await D1.prepare(`SELECT count(*) AS n FROM articles_fts`).first<{ n: number }>();
check("one FTS row", ftsCount?.n === 1, `got ${ftsCount?.n}`);
const row = await D1.prepare(`SELECT status, title_zh, model FROM articles WHERE id = ?`)
  .bind(claimed!.id)
  .first<{ status: string; title_zh: string; model: string }>();
check("status published", row?.status === "published", JSON.stringify(row));
check("chinese title stored", row?.title_zh === "标题");
check(
  "searchable by bigram",
  (await D1.prepare(`SELECT id FROM articles_fts WHERE articles_fts MATCH ?`).bind(`"正文"`).all())
    .results!.length === 1,
);

console.log("republish does not duplicate the index");
await publish(D1, claimed!.id, {
  titleZh: "新标题",
  contentZh: "新正文。",
  model: "test-model",
  gates: [],
});
const ftsCount2 = await D1.prepare(`SELECT count(*) AS n FROM articles_fts`).first<{ n: number }>();
check("still one FTS row", ftsCount2?.n === 1, `got ${ftsCount2?.n}`);
// A bigram that exists only in the replaced body. \`正文\` would not do: it is in
// both \`正文内容。\` and \`新正文。\`, so it correctly survives the update.
const oldHit = await D1.prepare(`SELECT id FROM articles_fts WHERE articles_fts MATCH ?`)
  .bind(`"内容"`)
  .all();
check("bigram from the replaced body is gone", oldHit.results!.length === 0);
const newHit = await D1.prepare(`SELECT id FROM articles_fts WHERE articles_fts MATCH ?`)
  .bind(`"新正"`)
  .all();
check("bigram from the new body is present", newHit.results!.length === 1);

console.log("reject and release");
const leftover = await D1.prepare(`SELECT id FROM articles WHERE status = 'pending'`).first<{
  id: string;
}>();
await reject(D1, leftover!.id, "gate failed");
check("rejected is not pending", (await stats(D1)).pending === 0, JSON.stringify(await stats(D1)));
await release(D1, leftover!.id, "retry me");
check("release returns it to pending", (await stats(D1)).pending === 1);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
