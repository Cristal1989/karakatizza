ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS fulfillment_json JSONB;
ALTER TABLE public.karapos_online_outbox ADD COLUMN IF NOT EXISTS retry_snapshot TEXT;
INSERT INTO public.karapos_online_migrations(version) VALUES (2) ON CONFLICT DO NOTHING;
