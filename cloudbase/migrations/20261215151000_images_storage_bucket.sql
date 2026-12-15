INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('galnet-images', 'galnet-images', true, 10485760, ARRAY['image/webp'])
ON CONFLICT (id) DO NOTHING;

CREATE POLICY galnet_images_public_read ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (bucket_id = 'galnet-images');
