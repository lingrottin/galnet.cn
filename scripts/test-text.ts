#!/usr/bin/env node
/**
 * Check the Han/Latin spacing rule used by the glossary descriptions.
 */
import { hasHanLatinAdjacency, spaceHanLatin } from "../lib/text.ts";

let passed = 0;
const failures: string[] = [];

function check(condition: boolean, label: string): void {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL ${label}`);
  }
}

check(spaceHanLatin("3307年") === "3307 年", "digit then Han");
check(spaceHanLatin("PA912行政机器人") === "PA912 行政机器人", "Latin run then Han");
check(spaceHanLatin("Cocijo等") === "Cocijo 等", "Latin then Han");
check(spaceHanLatin("等Cocijo") === "等 Cocijo", "Han then Latin");
check(
  spaceHanLatin("Hermine Delarue 领导") === "Hermine Delarue 领导",
  "an existing space is kept",
);
check(spaceHanLatin("II 型") === "II 型", "an already spaced pair is unchanged");
check(spaceHanLatin("30%的") === "30%的", "a percent sign is not a letter or digit");
check(spaceHanLatin("0/0/0。") === "0/0/0。", "digits and punctuation alone are unchanged");
check(!hasHanLatinAdjacency(spaceHanLatin("3307年PA912行政")), "spacing removes every adjacency");
check(hasHanLatinAdjacency("3307年"), "an adjacency is detected");

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
