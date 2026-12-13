-- An English full-text index.
--
-- The Chinese index (articles_fts) holds bigrams and therefore cannot answer a
-- query typed in English: 「塔族」 is what the translator wrote, and "Thargoid"
-- appears nowhere in the rendered archive. Until now a reader who knew the game
-- but not the glossary got zero results.
--
-- This table is a second, ordinary FTS5 index over the English originals. It is
-- deliberately separate rather than two more columns on articles_fts: FTS5
-- cannot alter a table in place, so a single merged index would mean rebuilding
-- all of it to change either language's tokenization.
--
-- `unicode61` is correct here where it is useless for Chinese: English has
-- spaces. Prefix matching ("thargoid"*) at query time covers the plural and
-- inflections, so no stemming is needed and no dictionary has to be maintained.
--
-- The content is stored (not contentless) because it is already in `articles`;
-- the duplicate costs 3.5 MB but lets bm25() and the snippet code run without a
-- join back to a 4 MB body per row.
CREATE VIRTUAL TABLE IF NOT EXISTS en_fts USING fts5(
  id UNINDEXED,
  title_en,
  body_en,
  tokenize='unicode61'
);
