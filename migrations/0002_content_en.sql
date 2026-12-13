-- Add the English body, so the reader can toggle to the original without a
-- second fetch. See the comment in 0002 for why it lives here rather than
-- staying in the crawler's output.
ALTER TABLE articles ADD COLUMN content_en TEXT;
