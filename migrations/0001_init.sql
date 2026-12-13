-- GalNet 中文站 schema.
--
-- Two tables hold text: `articles` holds what is rendered, `articles_fts`
-- holds what is searched. They are not the same string, and that split is the
-- whole design.
--
-- Chinese has no word boundaries, so SQLite's bundled tokenizers cannot index
-- it. `unicode61` treats a run of Han characters as one token, so 「龙洞」 does
-- not match 「龙洞岩场」; `trigram` fixes 3+ characters but returns nothing for
-- the two-character queries that make up most Chinese searches. Neither fails
-- loudly — they just return too little.
--
-- So the app splits text itself before it reaches FTS: every adjacent pair of
-- Han characters becomes a token (bigram indexing), and Latin runs stay whole.
-- Bigrams need no dictionary, so they never miss an unknown proper noun — which
-- mattered here, because this archive is mostly place names.
--
-- The cost is that the indexed form is not readable, and FTS5's snippet() would
-- highlight "【塔族】族打 打算 算攻 攻击 击哪". So snippets are generated from
-- `articles.content_zh`, not from the index. That is why the bodies are stored
-- twice: once to read, once to search.

DROP TABLE IF EXISTS articles;
DROP TABLE IF EXISTS articles_fts;

CREATE TABLE articles (
  -- Slug from the Frontier URL. Stable, and what the public URL uses.
  id                TEXT PRIMARY KEY,
  url               TEXT NOT NULL UNIQUE,

  -- In-universe date, 'YYYY-MM-DD'. Sorting key and the archive's calendar.
  published         TEXT NOT NULL,

  title_en          TEXT NOT NULL,
  title_zh          TEXT,
  -- Rendered Chinese. Paragraphs separated by a blank line, as rendered.
  content_zh        TEXT,
  content_en_chars  INTEGER NOT NULL,

  -- R2 key: the banner's SHA-256, or NULL when the article had none.
  --
  -- Content-addressed, so an image is immutable: if the source changes, the
  -- hash changes and it is a new key. Every object can therefore be served
  -- with `immutable` and never purged.
  image_key         TEXT,

  -- Lifecycle. `draft` means translated but not trusted enough to show;
  -- `rejected` means the pipeline gave up. Only `published` is public.
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','translating','draft','published','rejected')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,

  model             TEXT,
  translated_at     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- The two access paths: newest-first browsing, and the year/month archive.
CREATE INDEX idx_articles_published ON articles(status, published DESC);
CREATE INDEX idx_articles_pending   ON articles(status, published) WHERE status IN ('pending','draft');

CREATE VIRTUAL TABLE articles_fts USING fts5(
  id UNINDEXED,
  -- Bigram-encoded forms. Writetime-derived, never rendered.
  title_seg,
  body_seg,
  -- Column order must match the bm25() weights passed to queries below:
  -- title 5.0, body 1.0.
  tokenize='unicode61'
);

-- Translation history. Re-translating is normal — the glossary grew for weeks
-- after the first pass — so the version that was replaced is kept rather than
-- overwritten. It is also what a cache purge keys on: when a revision lands,
-- the rendered page must be dropped even though its URL never changed.
CREATE TABLE revisions (
  article_id  TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  title_zh    TEXT NOT NULL,
  content_zh  TEXT NOT NULL,
  model       TEXT,
  -- JSON: the gate results at the time. Without these, a later reader cannot
  -- tell a clean translation from one that squeaked through.
  gates       TEXT,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (article_id, created_at)
);
