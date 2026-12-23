/**
 * Offline checks for the translation gates (pure functions, no database).
 */
import { runArchiveGates, runGates } from "../lib/pipeline/gates.ts";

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

/* Archive gates: the full set the local re-translation harness runs. */

check(
  "archive: clean translation passes",
  runArchiveGates({
    source: "The Thargoids attacked HIP 18843 in 3308.\n\nFour ships were lost.",
    translation: "3308 年，塔族袭击了 HIP 18843。\n\n四艘飞船失踪。",
    sourceTitle: "Attack at HIP 18843",
    translationTitle: "HIP 18843 袭击事件",
    spans,
  }).passed,
);

check(
  "archive: collapsed paragraphs fail",
  !runArchiveGates({
    source: "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.",
    translation: "第一段。第二段。第三段。",
    sourceTitle: "Three paragraphs",
    translationTitle: "三段",
    spans: [],
  }).passed,
);

check(
  "archive: a title with no Chinese fails",
  !runArchiveGates({
    source: "The station was attacked.",
    translation: "空间站遭到袭击。",
    sourceTitle: "Attack",
    translationTitle: "Attack",
    spans: [],
  }).passed,
);

check(
  "archive: a markdown fence fails",
  !runArchiveGates({
    source: "The station was attacked.",
    translation: "```\n空间站遭到袭击。\n```",
    sourceTitle: "Attack",
    translationTitle: "袭击",
    spans: [],
  }).passed,
);

check(
  "archive: a missing Han/Latin space fails",
  !runArchiveGates({
    source: "The Thargoids attacked the station.",
    translation: "塔族Thargoid袭击了空间站。",
    sourceTitle: "Attack",
    translationTitle: "袭击",
    spans: [],
  }).passed,
);

check(
  "archive: an unused glossary term is advisory, not blocking",
  (() => {
    const report = runArchiveGates({
      source: "The Federation announced a new policy.",
      translation: "联邦宣布了政策。",
      sourceTitle: "News",
      translationTitle: "新闻",
      suppliedTerms: { Federation: "联邦", "new policy": "新政策" },
      glossary: { lookup: {} },
      spans: [],
    });
    return report.passed && report.advisory.some((outcome) => !outcome.passed);
  })(),
);

check(
  "archive: leftover English is advisory, not blocking",
  (() => {
    const report = runArchiveGates({
      source: "The Federation announced a new policy.",
      translation: "联邦宣布了 unchecked 政策。",
      sourceTitle: "News",
      translationTitle: "新闻",
      suppliedTerms: {},
      glossary: { lookup: {} },
      spans: [],
    });
    return (
      report.passed &&
      report.advisory.some((outcome) => outcome.gate === "leftover-english" && !outcome.passed)
    );
  })(),
);

check(
  "archive: a repeated source gloss fails",
  !runArchiveGates({
    source: "Calhuacan visited the station. Calhuacan returned.",
    translation: "卡尔瓦坎（Calhuacan）访问了空间站。卡尔瓦坎（Calhuacan）离开了。",
    sourceTitle: "Calhuacan",
    translationTitle: "卡尔瓦坎",
    spans: [],
  }).passed,
);

check(
  "archive: a source gloss at first appearance passes",
  runArchiveGates({
    source: "Calhuacan visited the station and returned.",
    translation: "卡尔瓦坎（Calhuacan）访问了空间站，然后离开了。",
    sourceTitle: "Calhuacan visits",
    translationTitle: "卡尔瓦坎来访",
    spans: [],
  }).passed,
);

check(
  "archive: a title with a source gloss fails",
  !runArchiveGates({
    source: "The station was attacked.",
    translation: "空间站遭到袭击。",
    sourceTitle: "Attack",
    translationTitle: "袭击（Attack）",
    spans: [],
  }).passed,
);

check(
  "archive: a parenthetical without Latin is ignored",
  runArchiveGates({
    source: "The first volume was published.",
    translation: "第一卷（上）出版了。",
    sourceTitle: "Publication",
    translationTitle: "出版",
    spans: [],
  }).passed,
);

check(
  "archive: a missing Han/digit space fails",
  !runArchiveGates({
    source: "In 3308 the station was attacked.",
    translation: "3308年空间站遭到袭击。",
    sourceTitle: "Attack",
    translationTitle: "袭击",
    spans: [],
  }).passed,
);

check(
  "pipeline gates do not judge paragraph structure",
  runGates({
    source: "One.\n\nTwo.\n\nThree.",
    translation: "一。二。三。",
    spans: [],
  }).passed,
);

/* Frontier's wordless numeric titles, and the abbreviation convention. */

check(
  "archive: a wordless numeric title passes when copied verbatim",
  runArchiveGates({
    source: "The explorer returned from the nebula.",
    translation: "探险家从星云中返回了。",
    sourceTitle: "5-70",
    translationTitle: "5-70",
    spans: [],
  }).passed,
);

check(
  "archive: a wordless numeric title fails when translated",
  !runArchiveGates({
    source: "The explorer returned from the nebula.",
    translation: "探险家从星云中返回了。",
    sourceTitle: "5-70",
    translationTitle: "五-七十",
    spans: [],
  }).passed,
);

const abbrGlossary = {
  lookup: {},
  abbreviations: {
    FSS: [{ abbreviation: "FSS", expansionZh: "联邦安全局" }],
  },
};

check(
  "archive: a bare abbreviation fails the convention gate",
  !runArchiveGates({
    source: "The FSS investigated the station.",
    translation: "FSS 调查了这座空间站。",
    sourceTitle: "Investigation",
    translationTitle: "调查",
    spans: [],
    glossary: abbrGlossary,
  }).passed,
);

check(
  "archive: 中文全称（缩写） passes the convention gate",
  runArchiveGates({
    source: "The FSS investigated the station.",
    translation: "联邦安全局（FSS）调查了这座空间站。",
    sourceTitle: "Investigation",
    translationTitle: "调查",
    spans: [],
    glossary: abbrGlossary,
  }).passed,
);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
