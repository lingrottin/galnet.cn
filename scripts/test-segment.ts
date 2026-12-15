/**
 * Offline checks for search query segmentation.
 */
import { englishTsQuery, isLatinQuery, likePattern, searchTerms } from "../src/lib/segment.ts";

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

check("Han query is not Latin", !isLatinQuery("塔族"));
check("English query is Latin", isLatinQuery("Thargoid"));
check("mixed query is not Latin", !isLatinQuery("塔族 Thargoid"));
check("single Han is a term", JSON.stringify(searchTerms("巡")) === '["巡"]');
check(
  "Latin designation stays one term",
  JSON.stringify(searchTerms("HIP 18843")) === '["HIP 18843"]',
);
check(
  "multi-term query splits",
  JSON.stringify(searchTerms("参议员 帕特雷乌斯")) === '["参议员","帕特雷乌斯"]',
);
check(
  "English tsquery uses prefix AND",
  englishTsQuery("Aegis Core") === "aegis:* & core:*",
  englishTsQuery("Aegis Core") ?? "null",
);
check("empty query has no tsquery", englishTsQuery("  ") === null);
check("LIKE pattern escapes wildcards", likePattern("50%_x") === "%50\\%\\_x%");
check("LIKE pattern wraps term", likePattern("塔族") === "%塔族%");

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
