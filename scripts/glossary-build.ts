#!/usr/bin/env node
/**
 * Build the four-table glossary manifest from the legacy glossary table.
 *
 * The legacy table is the cloud copy in `data/galnet.sqlite` (the `glossary`
 * table). The manifest is the editable source of truth for the new tables:
 * `glossary/concepts.json` and `glossary/abbreviations.json`.
 *
 * The manifest is deliberately explicit about two things the old table could
 * not express:
 *
 *   - one Chinese rendering can belong to several concepts (FSS = 联邦安全局 /
 *     全光谱扫描). `split` says which legacy row feeds which concept.
 *   - one concept can absorb several legacy rows (联邦安全局 + the malformed
 *     FSS row, 联盟防卫军 + 联盟防卫军（ADF）). `legacy` lists them.
 *
 * Descriptions live in `glossary/descriptions.json`, keyed by concept id. They
 * are written by hand (or by the model) and reviewed in `glossary/review.html`;
 * the builder only injects them.
 *
 * Usage:
 *   node scripts/glossary-build.ts
 *   GLOSSARY_WIKI_TITLES=/path/to/titles.txt node scripts/glossary-build.ts
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(import.meta.dirname, "..");
const DB_PATH = path.join(ROOT, "data/galnet.sqlite");
const OUT_DIR = path.join(ROOT, "glossary");
const DESCRIPTIONS_PATH = path.join(OUT_DIR, "descriptions.json");
const CONCEPTS_PATH = path.join(OUT_DIR, "concepts.json");
const ABBREVIATIONS_PATH = path.join(OUT_DIR, "abbreviations.json");
const WIKI_TITLES =
  process.env.GLOSSARY_WIKI_TITLES ??
  "/var/home/enita/Documents/elite-dangerous-wiki/elite-dangerous.fandom.com-20261222-wikidump/elite-dangerous.fandom.com-20261222-titles.txt";

interface LegacyRow {
  zh: string;
  en: string;
  category: string;
  annotate: number;
}

interface Override {
  id: string;
  zh?: string;
  en?: string[];
  category?: string;
  mark?: boolean;
  /** Legacy rows absorbed into this concept. */
  legacy?: string[];
  /** Legacy rows split across concepts; `forms` limits which forms this one takes. */
  split?: { zh: string; forms?: string[] }[];
}

interface Concept {
  id: string;
  zh: string;
  en: string[];
  category: string;
  description: string | null;
  fandom_url: string | null;
  mark_in_article: boolean;
  legacy: string[];
  split: { zh: string; forms?: string[] }[];
}

interface Abbreviation {
  abbreviation: string;
  expansion_en: string;
  expansion_zh: string;
  concept_id: string;
  context_note: string | null;
  sort_order: number;
}

const FSS_ROW = "联邦安全局/全光谱扫描（根据上下文而定）";

/**
 * The deliberate deviations from the automatic one-row-one-concept mapping.
 *
 * Everything not listed here becomes a concept whose id is a slug of its first
 * English form. The overrides below either merge rows that describe the same
 * thing, split the one ambiguous row, or give an id a readable name.
 */
const OVERRIDES: Override[] = [
  {
    id: "federal-security-service",
    zh: "联邦安全局",
    en: ["Federal Security Service", "FSS"],
    category: "organisation",
    mark: true,
    legacy: ["联邦安全局"],
    split: [{ zh: FSS_ROW, forms: ["FSS"] }],
  },
  {
    id: "full-spectrum-system-scanner",
    zh: "全光谱扫描",
    en: ["FSS"],
    category: "technology",
    mark: true,
    split: [{ zh: FSS_ROW }],
  },
  {
    id: "alliance-defence-force",
    zh: "联盟防卫军",
    en: ["Alliance Defence Force", "ADF"],
    category: "organisation",
    legacy: ["联盟防卫军", "联盟防卫军（ADF）"],
  },
  {
    id: "imperial-internal-security-service",
    zh: "帝国内部安全局",
    en: ["Imperial Internal Security Service", "IISS"],
    category: "organisation",
    legacy: ["帝国内部安全局", "帝国内部安全局（IISS）"],
  },
  {
    id: "thargoid-advocacy-project",
    zh: "塔族倡导计划",
    en: ["Thargoid Advocacy Project", "TAP"],
    category: "organisation",
    legacy: ["塔族倡导计划", "塔族倡导计划（TAP）"],
  },
  {
    id: "deep-space-surveys",
    zh: "深空勘测局",
    en: ["Deep Space Surveys", "DSS"],
    category: "organisation",
    legacy: ["深空勘测局", "深空勘测局（DSS）"],
  },
  {
    id: "neo-marlinist-liberation-army",
    zh: "新马林主义解放军（NMLA）",
    en: ["Neo-Marlinist Liberation Army", "NMLA"],
    category: "organisation",
  },
  {
    id: "anti-xeno",
    zh: "反异形",
    en: ["AX"],
    category: "jargon",
  },
  {
    id: "surface-recon-vehicle",
    zh: "地面侦察车",
    en: ["SRV"],
    category: "technology",
  },
  {
    id: "universal-galactic-time",
    zh: "银河通用时间",
    en: ["UGT"],
    category: "jargon",
  },
  {
    id: "interstellar-health-organisation",
    zh: "星际卫生组织（IHO）",
    en: ["IHO"],
    category: "organisation",
  },
  {
    id: "intergalactic-naval-reserve-arm",
    zh: "星际海军预备军（INRA）",
    en: ["INRA"],
    category: "organisation",
  },
  {
    id: "xeno-strike-force",
    zh: "异形打击部队（XSF）",
    en: ["XSF"],
    category: "organisation",
  },
  {
    id: "imperial-senate",
    zh: "帝国参议院",
    en: ["Senate", "Imperial Senate"],
    category: "organisation",
  },
  {
    id: "alliance-assembly",
    zh: "联盟议会",
    en: ["Assembly", "Alliance Assembly"],
    category: "organisation",
  },
  {
    id: "federal-congress",
    zh: "联邦国会",
    en: ["Congress", "Federal Congress"],
    category: "organisation",
  },
  {
    id: "marlinism",
    zh: "马林主义",
    en: ["Marlinist", "Marlinists", "Marlinism"],
    category: "jargon",
  },
  {
    id: "neo-marlinism",
    zh: "新马林主义",
    en: ["Neo-Marlinist", "Neo-Marlinism"],
    category: "jargon",
  },
  {
    id: "frontline-solutions",
    zh: "前线解决方案公司",
    en: ["Frontline", "Frontline Solutions"],
    category: "organisation",
  },
  {
    id: "maelstrom",
    zh: "风暴眼",
    en: ["Maelstroms", "Maelstrom"],
    category: "jargon",
  },
  {
    id: "supercruise-overcharge",
    en: ["Supercruise Overcharge", "SCO"],
  },
  {
    id: "proactive-detection-bureau",
    en: ["Proactive Detection Bureau", "PDB"],
  },
  {
    id: "frame-shift-drive",
    en: ["Frame Shift Drive", "FSD"],
  },
];

/**
 * Abbreviation candidates. `expansion_zh` is the plain expansion; the translator
 * is told to write 中文全称（缩写）. The FSS row is the reason this table exists:
 * the same three letters mean two different things.
 */
const ABBREVIATIONS: Abbreviation[] = [
  {
    abbreviation: "FSS",
    expansion_en: "Federal Security Service",
    expansion_zh: "联邦安全局",
    concept_id: "federal-security-service",
    context_note: "联邦的情报/安全机构",
    sort_order: 0,
  },
  {
    abbreviation: "FSS",
    expansion_en: "Full Spectrum System Scanner",
    expansion_zh: "全光谱扫描",
    concept_id: "full-spectrum-system-scanner",
    context_note: "探索用的扫描模式或设备",
    sort_order: 1,
  },
  {
    abbreviation: "AX",
    expansion_en: "Anti-Xeno",
    expansion_zh: "反异形",
    concept_id: "anti-xeno",
    context_note: "反异形作战、装备或行动",
    sort_order: 100,
  },
  {
    abbreviation: "FIA",
    expansion_en: "Federal Intelligence Agency",
    expansion_zh: "联邦情报局",
    concept_id: "federal-intelligence-agency",
    context_note: "联邦情报机构",
    sort_order: 101,
  },
  {
    abbreviation: "IISS",
    expansion_en: "Imperial Internal Security Service",
    expansion_zh: "帝国内部安全局",
    concept_id: "imperial-internal-security-service",
    context_note: "帝国安全机构",
    sort_order: 102,
  },
  {
    abbreviation: "NMLA",
    expansion_en: "Neo-Marlinist Liberation Army",
    expansion_zh: "新马林主义解放军",
    concept_id: "neo-marlinist-liberation-army",
    context_note: "新马林主义武装组织",
    sort_order: 103,
  },
  {
    abbreviation: "TAP",
    expansion_en: "Thargoid Advocacy Project",
    expansion_zh: "塔族倡导计划",
    concept_id: "thargoid-advocacy-project",
    context_note: "塔族和平倡导组织",
    sort_order: 104,
  },
  {
    abbreviation: "ADF",
    expansion_en: "Alliance Defence Force",
    expansion_zh: "联盟防卫军",
    concept_id: "alliance-defence-force",
    context_note: "联盟军事力量",
    sort_order: 105,
  },
  {
    abbreviation: "DSS",
    expansion_en: "Deep Space Surveys",
    expansion_zh: "深空勘测局",
    concept_id: "deep-space-surveys",
    context_note: "深空勘测机构",
    sort_order: 106,
  },
  {
    abbreviation: "ACT",
    expansion_en: "Affiliated Counter-Terrorism Unit",
    expansion_zh: "联合反恐部队",
    concept_id: "act",
    context_note: "联合反恐部队",
    sort_order: 107,
  },
  {
    abbreviation: "XSF",
    expansion_en: "Xeno Strike Force",
    expansion_zh: "异形打击部队",
    concept_id: "xeno-strike-force",
    context_note: "异形打击部队",
    sort_order: 108,
  },
  {
    abbreviation: "IHO",
    expansion_en: "Interstellar Health Organisation",
    expansion_zh: "星际卫生组织",
    concept_id: "interstellar-health-organisation",
    context_note: "星际卫生组织",
    sort_order: 109,
  },
  {
    abbreviation: "INRA",
    expansion_en: "Intergalactic Naval Reserve Arm",
    expansion_zh: "星际海军预备军",
    concept_id: "intergalactic-naval-reserve-arm",
    context_note: "星际海军预备军",
    sort_order: 110,
  },
  {
    abbreviation: "UGT",
    expansion_en: "Universal Galactic Time",
    expansion_zh: "银河通用时间",
    concept_id: "universal-galactic-time",
    context_note: "银河通用时间",
    sort_order: 111,
  },
  {
    abbreviation: "SRV",
    expansion_en: "Surface Recon Vehicle",
    expansion_zh: "地面侦察车",
    concept_id: "surface-recon-vehicle",
    context_note: "地面侦察车",
    sort_order: 112,
  },
  {
    abbreviation: "FSD",
    expansion_en: "Frame Shift Drive",
    expansion_zh: "空间折叠引擎",
    concept_id: "frame-shift-drive",
    context_note: "空间折叠引擎",
    sort_order: 113,
  },
  {
    abbreviation: "SCO",
    expansion_en: "Supercruise Overcharge",
    expansion_zh: "超巡加速",
    concept_id: "supercruise-overcharge",
    context_note: "超巡加速",
    sort_order: 114,
  },
  {
    abbreviation: "PDB",
    expansion_en: "Proactive Detection Bureau",
    expansion_zh: "主动侦测局",
    concept_id: "proactive-detection-bureau",
    context_note: "主动侦测局",
    sort_order: 115,
  },
];

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The first glossary had no abbreviation table, so many rows were entered as
 * "译名（ABBR）". The abbreviation now lives in `glossary_abbreviations`, so the
 * parenthetical must not stay in the term's translation. Chinese parentheticals
 * (e.g. "联邦安全局/全光谱扫描（根据上下文而定）") are kept.
 */
function cleanZh(value: string): string {
  return value.replace(/\s*[（(][^）)]*[A-Za-z][^）)]*[）)]\s*/g, "").trim();
}

function matchingRule(form: string): "word" | "phrase" {
  return /^[A-Za-z][A-Za-z-]*$/.test(form) ? "word" : "phrase";
}

function loadLegacyRows(): LegacyRow[] {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    return db
      .prepare("SELECT zh, en, category, annotate FROM glossary ORDER BY zh")
      .all() as unknown as LegacyRow[];
  } finally {
    db.close();
  }
}

function loadDescriptions(): Record<string, string> {
  if (!existsSync(DESCRIPTIONS_PATH)) return {};
  const parsed = JSON.parse(readFileSync(DESCRIPTIONS_PATH, "utf8")) as Record<string, string>;
  return parsed;
}

function loadWikiTitles(): Map<string, string> {
  if (!existsSync(WIKI_TITLES)) return new Map();
  const map = new Map<string, string>();
  for (const line of readFileSync(WIKI_TITLES, "utf8").split("\n")) {
    const title = line.trim();
    if (
      !title ||
      title.startsWith("Talk:") ||
      title.startsWith("File:") ||
      title.startsWith("Category:")
    ) {
      continue;
    }
    const key = title.toLowerCase().replace(/[’']/g, "'");
    if (!map.has(key)) map.set(key, title);
  }
  return map;
}

function fandomFor(forms: string[], titles: Map<string, string>): string | null {
  const candidates: string[] = [];
  for (const form of forms) {
    candidates.push(form);
    candidates.push(form.replace(/\s*\(.*?\)\s*/g, "").trim());
    candidates.push(form.replace(/\s+Mk\s+\w+$/i, "").trim());
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    const title = titles.get(candidate.toLowerCase().replace(/[’']/g, "'"));
    if (title) return wikiUrl(title);
  }
  return null;
}

function wikiUrl(title: string): string {
  return `https://elite-dangerous.fandom.com/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;
}

/**
 * Hand-picked wiki titles for concepts whose English form is an abbreviation or
 * a synonym. Only titles confirmed to exist in the local dump are listed; the
 * rest are better left unlinked than pointing at a red link.
 */
const FANDOM_TITLES: Record<string, string> = {
  "ocellus-starport": "Ocellus",
  superpowers: "Superpower",
  "human-tech-broker": "Tech Broker",
  "duval-family": "Duval",
  "the-mars-tribune": "Mars Tribune",
  "the-tau-ceti-journal": "Tau Ceti Journal",
  "full-spectrum-system-scanner": "Full Spectrum System Scanner",
  "unknown-artefact": "Unknown Artefact",
  simguru: "Simguru Pranav Antal",
  "interstellar-health-organisation": "Interstellar Health Organisation",
  "universal-galactic-time": "Universal Galactic Time",
};

function main(): void {
  const legacy = loadLegacyRows();
  const descriptions = loadDescriptions();
  const titles = loadWikiTitles();

  const byZh = new Map<string, LegacyRow>();
  for (const row of legacy) byZh.set(row.zh, row);

  const auto = new Map<string, Concept>();
  for (const row of legacy) {
    const forms = JSON.parse(row.en) as string[];
    const id = slug(forms[0] ?? row.zh);
    auto.set(row.zh, {
      id,
      zh: cleanZh(row.zh),
      en: forms,
      category: row.category,
      description: descriptions[id] ?? null,
      fandom_url: fandomFor(forms, titles),
      mark_in_article: Number(row.annotate) === 1,
      legacy: [row.zh],
      split: [],
    });
  }

  const concepts = new Map<string, Concept>(auto);

  for (const override of OVERRIDES) {
    const sources: LegacyRow[] = [];
    if (override.legacy) {
      for (const zh of override.legacy) {
        const row = byZh.get(zh);
        if (!row) throw new Error(`override ${override.id}: unknown legacy row ${zh}`);
        sources.push(row);
      }
    }
    if (override.split) {
      for (const part of override.split) {
        const row = byZh.get(part.zh);
        if (!row) throw new Error(`override ${override.id}: unknown split row ${part.zh}`);
        sources.push(row);
      }
    }
    if (sources.length === 0) {
      const byId = [...auto.values()].find((c) => c.id === override.id);
      const byName = [...auto.values()].find((c) => c.zh === cleanZh(override.zh ?? ""));
      const source = byId ?? byName;
      if (!source) throw new Error(`override ${override.id}: no source row`);
      // `auto` is keyed by the raw legacy `zh`; the concept stores the cleaned one.
      sources.push(byZh.get(source.legacy[0]!)!);
    }

    for (const row of sources) concepts.delete(row.zh);

    const source = sources[0]!;
    const sourceForms = JSON.parse(source.en) as string[];
    const en = override.en ?? sourceForms;
    const id = override.id;
    const zh = cleanZh(override.zh ?? source.zh);

    for (const part of override.split ?? []) {
      if (part.forms) {
        const row = byZh.get(part.zh)!;
        const forms = JSON.parse(row.en) as string[];
        for (const form of part.forms) {
          if (!forms.includes(form)) {
            throw new Error(`override ${id}: split form ${form} not in ${part.zh}`);
          }
        }
      }
    }

    concepts.set(id, {
      id,
      zh,
      en,
      category: override.category ?? source.category,
      description: descriptions[id] ?? null,
      fandom_url: fandomFor(en, titles),
      mark_in_article: override.mark ?? Number(source.annotate) === 1,
      legacy: override.legacy ?? [source.zh],
      split: override.split ?? [],
    });
  }

  // The first glossary had no abbreviation table, so several concepts were
  // keyed by an abbreviation ("ACT", "IHO"). The abbreviation now lives in
  // `glossary_abbreviations`; the concept keeps its full form as the
  // translation entry, which is also what the reader sees.
  const abbreviationForms = new Set(ABBREVIATIONS.map((a) => a.abbreviation));
  const byId = new Map([...concepts.values()].map((concept) => [concept.id, concept]));
  for (const abbreviation of ABBREVIATIONS) {
    if (!abbreviation.concept_id) continue;
    const concept = byId.get(abbreviation.concept_id);
    if (!concept) throw new Error(`ABBREVIATIONS: unknown concept ${abbreviation.concept_id}`);
    if (!concept.en.includes(abbreviation.expansion_en)) {
      concept.en.unshift(abbreviation.expansion_en);
    }
  }
  for (const concept of concepts.values()) {
    const full = concept.en.filter((form) => !abbreviationForms.has(form));
    if (full.length > 0) concept.en = full;
  }

  // Recompute the wiki link from the full forms: an abbreviation such as DSS
  // can point at an unrelated page (the Detailed Surface Scanner).
  for (const concept of concepts.values()) {
    concept.fandom_url = fandomFor(concept.en, titles);
  }

  for (const [id, title] of Object.entries(FANDOM_TITLES)) {
    const concept = [...concepts.values()].find((c) => c.id === id);
    if (!concept) throw new Error(`FANDOM_TITLES: unknown concept ${id}`);
    if (!titles.has(title.toLowerCase().replace(/[’']/g, "'"))) {
      throw new Error(`FANDOM_TITLES: ${title} is not in the wiki title dump`);
    }
    concept.fandom_url = wikiUrl(title);
  }

  // Every legacy row must be covered by at least one concept. A row covered by
  // two concepts is only allowed when at least one of them is a split.
  const coverage = new Map<string, { concepts: string[]; splits: string[] }>();
  for (const concept of concepts.values()) {
    for (const zh of concept.legacy) {
      const entry = coverage.get(zh) ?? { concepts: [], splits: [] };
      entry.concepts.push(concept.id);
      coverage.set(zh, entry);
    }
    for (const part of concept.split) {
      const entry = coverage.get(part.zh) ?? { concepts: [], splits: [] };
      entry.concepts.push(concept.id);
      entry.splits.push(concept.id);
      coverage.set(part.zh, entry);
    }
  }

  const uncovered = legacy.filter((row) => !coverage.has(row.zh));
  if (uncovered.length > 0) {
    throw new Error(
      `uncovered legacy rows: ${uncovered.map((row) => `${row.zh} (${row.en})`).join(", ")}`,
    );
  }
  for (const row of legacy) {
    const entry = coverage.get(row.zh)!;
    if (entry.concepts.length > 1 && entry.splits.length === 0) {
      throw new Error(`legacy row ${row.zh} is covered by ${entry.concepts.join(", ")}`);
    }
  }

  const ordered = [...concepts.values()].sort((a, b) => a.zh.localeCompare(b.zh, "zh-Hans-CN"));

  const missingDescriptions = ordered.filter((c) => !c.description).map((c) => c.id);
  const manifest = {
    version: 1,
    generated_at: new Date().toISOString(),
    counts: {
      concepts: ordered.length,
      reader_entries: ordered.length,
      translation_entries: ordered.reduce((n, c) => n + c.en.length, 0),
      abbreviations: ABBREVIATIONS.length,
      with_description: ordered.filter((c) => c.description).length,
    },
    concepts: ordered.map((c) => ({
      ...c,
      translation_entries: c.en.map((form) => ({
        source_en: form,
        target_zh: c.zh,
        matching_rule: matchingRule(form),
        context_note: null,
      })),
    })),
  };

  const abbreviations = {
    version: 1,
    generated_at: new Date().toISOString(),
    abbreviations: [...ABBREVIATIONS].sort(
      (a, b) => a.sort_order - b.sort_order || a.abbreviation.localeCompare(b.abbreviation),
    ),
  };

  writeFileSync(CONCEPTS_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(ABBREVIATIONS_PATH, `${JSON.stringify(abbreviations, null, 2)}\n`);

  console.log(
    `wrote ${path.relative(ROOT, CONCEPTS_PATH)}: ${ordered.length} concepts, ` +
      `${manifest.counts.translation_entries} translation entries, ` +
      `${ABBREVIATIONS.length} abbreviation candidates`,
  );
  console.log(`descriptions: ${manifest.counts.with_description}/${ordered.length}`);
  if (missingDescriptions.length > 0) {
    console.log(`missing descriptions (${missingDescriptions.length}):`);
    for (const id of missingDescriptions) console.log(`  ${id}`);
  }
}

main();
