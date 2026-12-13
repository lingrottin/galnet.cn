-- The glossary, as data rather than a bundled JSON module.
--
-- It is small (252 Chinese renderings) but it is not static: terms get added
-- and re-rendered, and a reader-facing annotation should follow that without
-- redeploying the site. Keeping it in D1 means one import command updates the
-- underlines on the whole archive.
--
-- `zh` is the match key, since matching runs Chinese -> English. The English
-- side is a JSON array because one rendering can come from several forms
-- (塔族 ← Thargoid, Thargoids) and the translated text cannot tell which was in
-- the source, so both are shown.
CREATE TABLE glossary (
  zh        TEXT PRIMARY KEY,
  en        TEXT NOT NULL,      -- JSON array of every English form
  category  TEXT NOT NULL,
  -- Whether to annotate on the reader side. A reader-facing judgement stored
  -- with the data, so it can be changed without a code deploy.
  annotate  INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX idx_glossary_annotate ON glossary(annotate) WHERE annotate = 1;
