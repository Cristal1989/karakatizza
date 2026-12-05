CREATE TABLE IF NOT EXISTS karapos_retail_migrations(version INTEGER PRIMARY KEY);

ALTER TABLE products ADD COLUMN IF NOT EXISTS karapos_archived BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE products ADD COLUMN IF NOT EXISTS karapos_price_missing BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS karapos_retail_categories(
  slug TEXT PRIMARY KEY,
  karapos_id UUID UNIQUE,
  name TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 10,
  is_visible BOOLEAN NOT NULL DEFAULT true,
  archived BOOLEAN NOT NULL DEFAULT false,
  CHECK (NOT (archived AND is_visible))
);

CREATE TABLE IF NOT EXISTS karapos_retail_product_map(
  site_id TEXT PRIMARY KEY REFERENCES products(id),
  karapos_id UUID NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS karapos_retail_outbox(
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  body JSONB NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','conflict','error','discarded')),
  detail JSONB,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  replacement_id UUID,
  resolution_at TIMESTAMPTZ,
  resolution_acknowledged_at TIMESTAMPTZ
);
ALTER TABLE karapos_retail_outbox ADD COLUMN IF NOT EXISTS priority_seq BIGINT;
CREATE INDEX IF NOT EXISTS karapos_retail_outbox_pending ON karapos_retail_outbox(seq) WHERE state IN ('pending','sending','conflict','error');
CREATE INDEX IF NOT EXISTS karapos_retail_outbox_priority ON karapos_retail_outbox((coalesce(priority_seq,seq)),seq)
  WHERE state IN ('pending','sending','conflict','error');

CREATE TABLE IF NOT EXISTS karapos_retail_cursor(
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK(singleton),
  epoch UUID,
  position BIGINT NOT NULL DEFAULT 0,
  last_sync_at TIMESTAMPTZ,
  binding_ready BOOLEAN NOT NULL DEFAULT false,
  acknowledged_epoch UUID,
  acknowledged_position BIGINT
);
INSERT INTO karapos_retail_cursor(singleton) VALUES(true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS karapos_retail_inbox(
  epoch UUID NOT NULL,
  seq BIGINT NOT NULL,
  operation_id UUID NOT NULL,
  source TEXT NOT NULL,
  body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(epoch,seq)
);

CREATE TABLE IF NOT EXISTS karapos_retail_shadow_queue(
  entity TEXT NOT NULL,
  id UUID NOT NULL,
  fields JSONB NOT NULL,
  receipt UUID NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY(entity,id)
);

CREATE OR REPLACE FUNCTION karapos_retail_item(p products) RETURNS JSONB LANGUAGE SQL STABLE AS $$
  SELECT jsonb_build_object('name',p.name,'price',CASE WHEN p.karapos_price_missing THEN NULL ELSE round(p.price*100) END,
    'categoryId',c.karapos_id,'sort',coalesce(p.priority,10),'visible',coalesce(p.is_visible,true),'archived',p.karapos_archived)
  FROM (VALUES(1)) AS present(n) LEFT JOIN karapos_retail_categories c ON c.slug=p.category;
$$;

CREATE OR REPLACE FUNCTION karapos_retail_category(c karapos_retail_categories) RETURNS JSONB LANGUAGE SQL IMMUTABLE AS $$
  SELECT jsonb_build_object('name',c.name,'sort',c.priority,'visible',c.is_visible,'archived',c.archived);
$$;

CREATE OR REPLACE FUNCTION karapos_retail_stage(entity_name TEXT,item UUID,prev JSONB,next JSONB) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  op UUID := coalesce(nullif(current_setting('karapos.retail_operation',true),'')::uuid,gen_random_uuid());
  before_patch JSONB;
  after_patch JSONB;
  first_patch JSONB;
  item_index INTEGER;
BEGIN
  IF prev IS NOT DISTINCT FROM next THEN RETURN; END IF;
  IF coalesce(next->>'name','')='' OR next->>'name'<>btrim(next->>'name') OR char_length(next->>'name')>240 OR
     next->>'name' ~ '[[:cntrl:]]' OR (next->>'sort')::numeric NOT BETWEEN 0 AND 100000 OR
     next->>'price' IS NOT NULL AND (next->>'price')::numeric NOT BETWEEN 0 AND 1000000000000
  THEN RAISE EXCEPTION 'Retail fields outside supported range' USING ERRCODE='22023'; END IF;
  IF prev IS NULL THEN
    after_patch := next;
  ELSE
    SELECT jsonb_object_agg(field,prev->field),jsonb_object_agg(field,next->field)
    INTO before_patch,after_patch FROM jsonb_object_keys(next) field
    WHERE prev->field IS DISTINCT FROM next->field;
  END IF;
  SELECT part,ord::integer-1 INTO first_patch,item_index FROM karapos_retail_outbox o
  CROSS JOIN LATERAL jsonb_array_elements(o.body->'changes') WITH ORDINALITY AS listed(part,ord)
  WHERE o.id=op AND part->>'entity'=entity_name AND part->>'id'=item::text;
  IF first_patch IS NOT NULL THEN
    IF first_patch->'before'='null'::jsonb THEN
      before_patch := NULL;
      after_patch := first_patch->'after' || after_patch;
    ELSE
      before_patch := before_patch || first_patch->'before';
      after_patch := first_patch->'after' || after_patch;
      SELECT jsonb_object_agg(field,before_patch->field),jsonb_object_agg(field,after_patch->field)
      INTO before_patch,after_patch FROM jsonb_object_keys(after_patch) field
      WHERE before_patch->field IS DISTINCT FROM after_patch->field;
    END IF;
    IF after_patch IS NULL THEN
      UPDATE karapos_retail_outbox SET body=jsonb_set(body,'{changes}',(body->'changes')-item_index) WHERE id=op;
      DELETE FROM karapos_retail_outbox WHERE id=op AND body->'changes'='[]'::jsonb;
    ELSE
      UPDATE karapos_retail_outbox SET body=jsonb_set(body,ARRAY['changes',item_index::text],
        jsonb_build_object('entity',entity_name,'id',item,'before',before_patch,'after',after_patch)) WHERE id=op;
    END IF;
  ELSE
    INSERT INTO karapos_retail_outbox(id,body) VALUES(op,jsonb_build_object('operationId',op,'changes',jsonb_build_array(
      jsonb_build_object('entity',entity_name,'id',item,'before',before_patch,'after',after_patch))))
    ON CONFLICT(id) DO UPDATE SET body=jsonb_set(karapos_retail_outbox.body,'{changes}',
      (karapos_retail_outbox.body->'changes') || (excluded.body->'changes'));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION karapos_retail_product_trigger() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  linked UUID;
  prev JSONB;
  next JSONB;
BEGIN
  IF current_setting('karapos.retail_capture',true) IS DISTINCT FROM 'site' THEN RETURN NEW; END IF;
  SELECT karapos_id INTO linked FROM karapos_retail_product_map WHERE site_id=NEW.id;
  IF linked IS NULL AND TG_OP='INSERT' THEN
    linked := gen_random_uuid();
    INSERT INTO karapos_retail_product_map(site_id,karapos_id) VALUES(NEW.id,linked);
  END IF;
  IF linked IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN prev := karapos_retail_item(OLD); END IF;
  next := karapos_retail_item(NEW);
  IF coalesce(NEW.is_visible,true) AND (next->'price'='null'::jsonb OR next->'categoryId'='null'::jsonb) THEN
    RAISE EXCEPTION 'Visible retail product requires price and mapped category' USING ERRCODE='23514';
  END IF;
  PERFORM karapos_retail_stage('items',linked,prev,next);
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION karapos_retail_category_trigger() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  prev JSONB;
BEGIN
  IF current_setting('karapos.retail_capture',true) IS DISTINCT FROM 'site' OR NEW.karapos_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.karapos_id IS NOT NULL THEN prev := karapos_retail_category(OLD); END IF;
  PERFORM karapos_retail_stage('categories',NEW.karapos_id,prev,karapos_retail_category(NEW));
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS karapos_retail_capture_products ON products;
CREATE TRIGGER karapos_retail_capture_products AFTER INSERT OR UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION karapos_retail_product_trigger();
DROP TRIGGER IF EXISTS karapos_retail_capture_categories ON karapos_retail_categories;
CREATE TRIGGER karapos_retail_capture_categories AFTER INSERT OR UPDATE ON karapos_retail_categories
  FOR EACH ROW EXECUTE FUNCTION karapos_retail_category_trigger();

INSERT INTO karapos_retail_migrations(version) VALUES(1) ON CONFLICT DO NOTHING;
