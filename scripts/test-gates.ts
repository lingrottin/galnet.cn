/**
 * Offline checks for the translation gates (pure functions, no database).
 */
import { runGates } from "../src/lib/pipeline/gates.ts";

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

const spans = [{ text: "HIP 18843", kind: "catalogue" as const }];

check(
  "clean translation passes",
  runGates({
    source: "The Thargoids attacked HIP 18843 in 3308 with 4 ships.",
    translation: "3308 年，塔族以 4 艘飞船袭击了 HIP 18843。",
    spans,
  }).passed,
);

check(
  "missing number fails",
  !runGates({
    source: "The Thargoids attacked HIP 18843 with 4 ships.",
    translation: "塔族袭击了 HIP 18843。",
    spans,
  }).passed,
);

check(
  "mangled designation fails",
  !runGates({
    source: "The Thargoids attacked HIP 18843 with 4 ships.",
    translation: "3308 年，塔族以 4 艘飞船袭击了 HIP 18844。",
    spans,
  }).passed,
);

check(
  "echoed source fails",
  !runGates({
    source: "The Thargoids attacked the station. ".repeat(10),
    translation: "The Thargoids attacked the station. ".repeat(10),
    spans: [],
  }).passed,
);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
