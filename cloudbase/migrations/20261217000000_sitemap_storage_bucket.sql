-- The bucket the generated sitemap lives in.
--
-- The sitemap is not built when a crawler asks for it. The PostgreSQL
-- instance bills by *active window*: a five-minute window in which the
-- database is touched at all costs a fixed 0.5 CU, whether that window saw one
-- statement or four thousand. A sitemap built per request walks the whole
-- `articles` table, so every crawler visit risked turning a cheap page view
-- into a billed window.
--
-- The archive changes only when the pipeline publishes, which Frontier does
-- every three or four days. So the pipeline generates the file when it
-- publishes and writes it here, and the sitemap route serves it from storage
-- without touching the database.
--
-- The bucket is public-read, like `galnet-images`: the file is a list of
-- public URLs, and the web function reads it with the environment's API Key.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('galnet-sitemap', 'galnet-sitemap', true, 1048576, ARRAY['text/plain'])
ON CONFLICT (id) DO NOTHING;

CREATE POLICY galnet_sitemap_public_read ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (bucket_id = 'galnet-sitemap');
