-- GalNet content schema: articles, revisions, glossary.
CREATE TABLE public.articles (
  id                text PRIMARY KEY,
  url               text NOT NULL UNIQUE,
  published         text NOT NULL,
  title_en          text NOT NULL,
  title_zh          text,
  content_zh        text,
  content_en        text,
  content_en_chars  integer NOT NULL,
  image_key         text,
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','translating','draft','published','rejected')),
  attempts          integer NOT NULL DEFAULT 0,
  last_error        text,
  model             text,
  translated_at     text,
  created_at        text NOT NULL,
  updated_at        text NOT NULL
);

CREATE INDEX idx_articles_published ON public.articles(status, published DESC);
CREATE INDEX idx_articles_pending ON public.articles(status, published)
  WHERE status IN ('pending','draft');

CREATE TABLE public.revisions (
  article_id  text NOT NULL REFERENCES public.articles(id) ON DELETE CASCADE,
  title_zh    text NOT NULL,
  content_zh  text NOT NULL,
  model       text,
  gates       text,
  created_at  text NOT NULL,
  PRIMARY KEY (article_id, created_at)
);

CREATE TABLE public.glossary (
  zh        text PRIMARY KEY,
  en        text NOT NULL,
  category  text NOT NULL,
  annotate  smallint NOT NULL DEFAULT 1
);
CREATE INDEX idx_glossary_annotate ON public.glossary(annotate) WHERE annotate = 1;

CREATE INDEX articles_title_zh_bigm ON public.articles USING gin (title_zh gin_bigm_ops);
CREATE INDEX articles_content_zh_bigm ON public.articles USING gin (content_zh gin_bigm_ops);

ALTER TABLE public.articles ADD COLUMN search_en tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title_en,'')), 'A') ||
    setweight(to_tsvector('english', coalesce(content_en,'')), 'B')
  ) STORED;
CREATE INDEX articles_search_en_gin ON public.articles USING gin (search_en);

ALTER TABLE public.articles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.glossary ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.articles, public.revisions, public.glossary FROM anon, authenticated;
