-- Four-table glossary.
--
-- The old `glossary` table stays in place for rollback. The application reads
-- the new tables; the seed script converts the old rows into them. See
-- `glossary/concepts.json` for the manifest and `scripts/glossary-build.ts` for
-- the conversion.
--
-- concepts       one row per real-world term, with the reader-facing description
-- reader_entries the Chinese form a reader sees, and the English display name
-- translation    one row per English source form -> Chinese rendering
-- abbreviations  one row per abbreviation -> one possible expansion
--
-- A concept can have several reader entries (联邦安全局 / 全光谱扫描) and several
-- translation entries (Thargoid / Thargoids). An abbreviation can point at
-- several concepts (FSS), which is the case the old single-row table could not
-- represent.

CREATE TABLE IF NOT EXISTS public.glossary_concepts (
  id             text PRIMARY KEY,
  category       text NOT NULL,
  description_zh text,
  fandom_url     text
);

CREATE TABLE IF NOT EXISTS public.glossary_reader_entries (
  concept_id      text NOT NULL REFERENCES public.glossary_concepts(id) ON DELETE CASCADE,
  zh_form         text NOT NULL,
  en_display      text NOT NULL,
  sort_order      integer NOT NULL DEFAULT 0,
  mark_in_article smallint NOT NULL DEFAULT 0,
  PRIMARY KEY (concept_id, zh_form)
);
CREATE INDEX IF NOT EXISTS idx_glossary_reader_zh
  ON public.glossary_reader_entries(zh_form);

CREATE TABLE IF NOT EXISTS public.glossary_translation_entries (
  concept_id    text NOT NULL REFERENCES public.glossary_concepts(id) ON DELETE CASCADE,
  source_en     text NOT NULL,
  target_zh     text NOT NULL,
  matching_rule text NOT NULL DEFAULT 'exact',
  context_note  text,
  PRIMARY KEY (concept_id, source_en)
);
CREATE INDEX IF NOT EXISTS idx_glossary_translation_source
  ON public.glossary_translation_entries(source_en);

CREATE TABLE IF NOT EXISTS public.glossary_abbreviations (
  abbreviation text NOT NULL,
  expansion_en text NOT NULL,
  expansion_zh text NOT NULL,
  concept_id   text REFERENCES public.glossary_concepts(id) ON DELETE SET NULL,
  context_note text,
  sort_order   integer NOT NULL DEFAULT 100,
  PRIMARY KEY (abbreviation, expansion_en)
);
CREATE INDEX IF NOT EXISTS idx_glossary_abbreviation
  ON public.glossary_abbreviations(abbreviation);

ALTER TABLE public.glossary_concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.glossary_reader_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.glossary_translation_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.glossary_abbreviations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.glossary_concepts, public.glossary_reader_entries,
  public.glossary_translation_entries, public.glossary_abbreviations
  FROM anon, authenticated;
