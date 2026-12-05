import {createHash,createHmac,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const slug=/^[a-z][a-z0-9_-]{0,47}$/u;
const idFilter=/^[A-Za-z0-9_-]{1,96}$/u;
const categoryNames={rolls:'Роли',maki:'Макі',sets:'Сети',sushi:'Суші',sushi_burger:'Суші бургер',
  snacks:'Салати і закуски',bowls:'Суші боули',drinks:'Напої',extras:'Додатково'};
const fields={items:['name','price','categoryId','sort','visible','archived'],categories:['name','sort','visible','archived']};
const states=new Set(['pending','sending','sent','error','conflict','discarded']);
const schema=new URL('./retail-bridge.sql',import.meta.url);
const safeInt=(value,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(value)&&value>=0&&value<=max;
const string=(value,max)=>typeof value==='string'&&value.length>0&&value.length<=max&&!/\p{Cc}/u.test(value);
const testField=(key,value)=>({
  name:()=>string(value,240)&&value.trim()===value,sort:()=>safeInt(value,100_000),price:()=>value===null||safeInt(value,1_000_000_000_000),
  categoryId:()=>value===null||typeof value==='string'&&uuid.test(value),visible:()=>typeof value==='boolean',archived:()=>typeof value==='boolean',
})[key]?.()===true;
const fail=code=>Object.assign(new Error(code),{code});

async function transaction(pool,fn){
  const client=await pool.connect();
  try{await client.query('BEGIN');const result=await fn(client);await client.query('COMMIT');return result;}
  catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
  finally{client.release();}
}

export async function initRetailBridge(pool){
  const migration=await readFile(schema,'utf8');
  await transaction(pool,async db=>{
    await db.query('SELECT pg_advisory_xact_lock(2908701)');
    await db.query(migration);
    for(const [index,[key,name]] of Object.entries(categoryNames).entries())
      await db.query(`INSERT INTO karapos_retail_categories(slug,name,priority) VALUES($1,$2,$3)
        ON CONFLICT(slug) DO NOTHING`,[key,name,index]);
  });
}

export function retailBridgeConfig(env=process.env){
  if(env.KARAPOS_RETAIL_BRIDGE!=='true')return null;
  const {KARAPOS_RETAIL_ORIGIN:origin,KARAPOS_RETAIL_KEY:key,KARAPOS_RETAIL_SOURCE:source='karakatytsia-web'}=env;
  try{
    const url=new URL(origin);
    if(url.protocol!=='https:'||url.origin!==origin||!slug.test(source)||!/^[A-Za-z0-9_-]{43}$/u.test(key||''))throw fail('RETAIL_CONFIGURATION');
    const idleSeconds=Number(env.KARAPOS_RETAIL_IDLE_SECONDS??45);
    if(!Number.isInteger(idleSeconds)||idleSeconds<45||idleSeconds>900)throw fail('RETAIL_CONFIGURATION');
    return {origin,key:Buffer.from(key,'base64url'),source,tenant:'karakatytsia',
      exchange:env.KARAPOS_RETAIL_EXCHANGE==='true',publish:env.KARAPOS_RETAIL_PUBLISH==='true',idleMs:idleSeconds*1000};
  }catch {throw fail('RETAIL_CONFIGURATION');}
}

export async function retailBridgeReady(pool){
  const {rows:[check]}=await pool.query("SELECT to_regclass('karapos_retail_cursor') IS NOT NULL AS present");
  if(!check?.present)return false;
  const {rows:[row]}=await pool.query('SELECT binding_ready FROM karapos_retail_cursor');
  return row?.binding_ready===true;
}

export async function bindRetailCatalog(pool,manifest){
  if(manifest?.approved!==true||!Array.isArray(manifest.categories)||!manifest.categories.length||!Array.isArray(manifest.items))
    throw fail('RETAIL_BINDING_APPROVAL');
  return transaction(pool,async db=>{
    await db.query('SELECT singleton FROM karapos_retail_cursor FOR UPDATE');
    for(const row of manifest.categories){
      if(!slug.test(row.slug)||!uuid.test(row.id))throw fail('RETAIL_BINDING_CATEGORY');
      const {rows:[old]}=await db.query('SELECT karapos_id FROM karapos_retail_categories WHERE slug=$1 FOR UPDATE',[row.slug]);
      if(!old||old.karapos_id&&old.karapos_id!==row.id)throw fail('RETAIL_BINDING_CATEGORY');
      await db.query('UPDATE karapos_retail_categories SET karapos_id=$2 WHERE slug=$1',[row.slug,row.id]);
    }
    for(const row of manifest.items){
      if(!idFilter.test(row.siteId)||!uuid.test(row.id)||!string(row.name,240)||!slug.test(row.category)||!safeInt(row.price,1_000_000_000_000))
        throw fail('RETAIL_BINDING_ITEM');
      const {rows:[old]}=await db.query(`SELECT p.name,p.category,p.price*100 AS cents,m.karapos_id
        FROM products p LEFT JOIN karapos_retail_product_map m ON m.site_id=p.id WHERE p.id=$1 FOR UPDATE OF p`,[row.siteId]);
      if(!old||old.name!==row.name||old.category!==row.category||Number(old.cents)!==row.price||old.karapos_id&&old.karapos_id!==row.id)
        throw fail('RETAIL_BINDING_CHANGED');
      await db.query(`INSERT INTO karapos_retail_product_map(site_id,karapos_id) VALUES($1,$2) ON CONFLICT(site_id) DO NOTHING`,[row.siteId,row.id]);
    }
    await db.query('UPDATE karapos_retail_cursor SET binding_ready=true');
    return {categories:manifest.categories.length,items:manifest.items.length};
  });
}

export async function websiteRetailChange(pool,operation){
  return transaction(pool,async db=>{
    const {rows:[cursor]}=await db.query('SELECT binding_ready FROM karapos_retail_cursor FOR SHARE');
    if(!cursor?.binding_ready)throw fail('RETAIL_BINDING_REQUIRED');
    await db.query("SELECT set_config('karapos.retail_capture','site',true),set_config('karapos.retail_operation',$1,true)",[randomUUID()]);
    return operation(db);
  });
}

export async function editWebsiteRetailProduct(pool,id,original,draft,write){
  return websiteRetailChange(pool,async db=>{
    const {rows:[row]}=await db.query(`SELECT name,price,category,priority,is_visible FROM products WHERE id=$1 FOR UPDATE`,[id]);
    if(!row)throw fail('RETAIL_PRODUCT_MISSING');
    const current={name:row.name,price:Number(row.price),category:row.category,priority:Number(row.priority??10),isVisible:row.is_visible!==false};
    if(!original||!string(original.name,240)||!safeInt(Math.round(original.price*100),1_000_000_000_000)||
        typeof original.price!=='number'||!slug.test(original.category)||!safeInt(original.priority,100_000)||
        typeof original.isVisible!=='boolean')throw fail('RETAIL_EDITOR_RELOAD');
    if(!testField('name',draft.name)||!testField('sort',draft.priority))throw fail('RETAIL_EDITOR_FIELDS');
    const result={...draft};
    for(const field of Object.keys(current)){
      if(draft[field]===original[field])result[field]=current[field];
      else if(current[field]!==original[field]&&current[field]!==draft[field])throw fail('RETAIL_EDITOR_CONFLICT');
    }
    return write(db,result);
  });
}

export async function retailCategories(pool,showHidden=false){
  const {rows}=await pool.query(`SELECT slug AS id,name,priority AS sort,is_visible AS visible,archived
    FROM karapos_retail_categories ${showHidden?'':'WHERE is_visible AND NOT archived'} ORDER BY priority,name,slug`);
  return rows;
}

export async function changeRetailCategory(pool,input){
  if(!testField('name',input?.name)||!testField('sort',input.sort)||!testField('visible',input.visible)||
      !testField('archived',input.archived)||input.visible&&input.archived)throw fail('RETAIL_CATEGORY_FIELDS');
  return websiteRetailChange(pool,async db=>{
    if(input.id===undefined){
      const canonical=randomUUID(),site='kara-'+canonical;
      await db.query(`INSERT INTO karapos_retail_categories(slug,karapos_id,name,priority,is_visible,archived) VALUES($1,$2,$3,$4,$5,$6)`,
        [site,canonical,input.name,input.sort,input.visible,input.archived]);
      return site;
    }
    if(!slug.test(input.id))throw fail('RETAIL_CATEGORY_FIELDS');
    const {rows:[current]}=await db.query(`SELECT name,priority AS sort,is_visible AS visible,archived
      FROM karapos_retail_categories WHERE slug=$1 AND karapos_id IS NOT NULL FOR UPDATE`,[input.id]);
    if(!current)throw fail('RETAIL_CATEGORY_UNMAPPED');
    if(!input.base||!fields.categories.every(field=>testField(field,input.base[field])))throw fail('RETAIL_EDITOR_RELOAD');
    const merged={};
    for(const field of fields.categories){
      if(input[field]===input.base[field])merged[field]=current[field];
      else if(current[field]!==input.base[field]&&current[field]!==input[field])throw fail('RETAIL_EDITOR_CONFLICT');
      else merged[field]=input[field];
    }
    if(merged.visible&&merged.archived)throw fail('RETAIL_EDITOR_CONFLICT');
    const result=await db.query(`UPDATE karapos_retail_categories SET name=$2,priority=$3,is_visible=$4,archived=$5
      WHERE slug=$1 AND karapos_id IS NOT NULL RETURNING slug`,[input.id,merged.name,merged.sort,merged.visible,merged.archived]);
    if(!result.rowCount)throw fail('RETAIL_CATEGORY_UNMAPPED');
    return result.rows[0].slug;
  });
}

function validateChange(change){
  const allowed=fields[change?.entity];
  if(!allowed||!uuid.test(change.id)||!change.after||typeof change.after!=='object'||Array.isArray(change.after))throw fail('RETAIL_INVALID_FEED');
  const keys=Object.keys(change.after);
  if(!keys.length||!keys.every(key=>allowed.includes(key)&&testField(key,change.after[key])))throw fail('RETAIL_INVALID_FEED');
  if(change.before===null){
    if(keys.length!==allowed.length)throw fail('RETAIL_INVALID_FEED');
  }else{
    if(!change.before||typeof change.before!=='object'||Array.isArray(change.before)||keys.length!==Object.keys(change.before).length||
        !keys.every(key=>Object.hasOwn(change.before,key)&&testField(key,change.before[key])))throw fail('RETAIL_INVALID_FEED');
  }
  return change;
}

async function websiteRow(db,entity,id){
  const {rows:[row]}=entity==='categories'?await db.query(`SELECT slug AS id,karapos_retail_category(c) fields
    FROM karapos_retail_categories c WHERE karapos_id=$1 FOR UPDATE`,[id]):await db.query(`SELECT p.id,karapos_retail_item(p) fields
    FROM products p JOIN karapos_retail_product_map m ON m.site_id=p.id WHERE m.karapos_id=$1 FOR UPDATE OF p`,[id]);
  return row;
}

async function applyWebsiteChange(db,change){
  const prior=await websiteRow(db,change.entity,change.id);
  if(!prior&&change.before!==null)throw fail('RETAIL_MISSING_BASELINE');
  const {rows:pending}=await db.query(`SELECT part->'after' AS patch FROM karapos_retail_outbox o
    CROSS JOIN LATERAL jsonb_array_elements(o.body->'changes') part
    WHERE o.state IN ('pending','sending','conflict','error') AND part->>'entity'=$1 AND part->>'id'=$2
    ORDER BY coalesce(o.priority_seq,o.seq),o.seq`,[change.entity,change.id]);
  const value=Object.assign({},prior?.fields,change.after,...pending.map(row=>row.patch));
  if(!fields[change.entity].every(key=>testField(key,value[key]))||value.archived&&value.visible||
      change.entity==='items'&&value.visible&&(value.price===null||value.categoryId===null))throw fail('RETAIL_INVALID_FEED');
  if(change.entity==='categories'){
    if(prior)await db.query('UPDATE karapos_retail_categories SET name=$2,priority=$3,is_visible=$4,archived=$5 WHERE slug=$1',
      [prior.id,value.name,value.sort,value.visible,value.archived]);
    else await db.query(`INSERT INTO karapos_retail_categories(slug,karapos_id,name,priority,is_visible,archived) VALUES($1,$2,$3,$4,$5,$6)`,
      ['kara-'+change.id,change.id,value.name,value.sort,value.visible,value.archived]);
    return;
  }
  let category='kara-unassigned';
  if(value.categoryId!==null){
    const {rows:[target]}=await db.query('SELECT slug FROM karapos_retail_categories WHERE karapos_id=$1',[value.categoryId]);
    if(!target)throw fail('RETAIL_CATEGORY_UNMAPPED');
    category=target.slug;
  }
  if(prior){
    await db.query(`UPDATE products SET name=$2,price=$3::numeric/100,category=$4,priority=$5,is_visible=$6,
      karapos_archived=$7,karapos_price_missing=$8 WHERE id=$1`,[prior.id,value.name,value.price??0,category,value.sort,value.visible,value.archived,value.price===null]);
  }else{
    const websiteId=randomUUID();
    await db.query(`INSERT INTO products(id,name,price,category,priority,is_visible,karapos_archived,karapos_price_missing)
      VALUES($1,$2,$3::numeric/100,$4,$5,$6,$7,$8)`,[websiteId,value.name,value.price??0,category,value.sort,value.visible,value.archived,value.price===null]);
    await db.query('INSERT INTO karapos_retail_product_map(site_id,karapos_id) VALUES($1,$2)',[websiteId,change.id]);
  }
}

async function rememberSiteRow(db,change){
  const row=await websiteRow(db,change.entity,change.id);
  if(!row)throw fail('RETAIL_MISSING_BASELINE');
  await db.query(`INSERT INTO karapos_retail_shadow_queue(entity,id,fields) VALUES($1,$2,$3::jsonb)
    ON CONFLICT(entity,id) DO UPDATE SET fields=excluded.fields,receipt=gen_random_uuid()`,[change.entity,change.id,JSON.stringify(row.fields)]);
}

export function createRetailTransport(settings,transport=fetch,clock=Date.now){
  const endpoint=`/v6/venues/${settings.tenant}/retail/sources/${settings.source}`;
  return async (suffix,data)=>{
    const path=endpoint+suffix;
    const method=data===undefined?'GET':'POST';
    const body=data===undefined?'':JSON.stringify(data);
    const hash=createHash('sha256').update(body).digest('hex');
    const timestamp=String(Math.floor(clock()/1000));
    const signature=createHmac('sha256',settings.key).update([timestamp,method,path,hash].join('\n')).digest('hex');
    const response=await transport(settings.origin+path,{method,redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{'x-karapos-retail-timestamp':timestamp,'x-karapos-retail-signature':signature,...(body?{'content-type':'application/json'}:{})},
      ...(body?{body}:{})});
    if(!response.ok){
      const retryHeader=response.headers.get('retry-after');
      const retryValue=retryHeader&&/^\d+$/u.test(retryHeader)?Number(retryHeader)*1000:
        retryHeader?Date.parse(retryHeader)-clock():0;
      const retryAfter=Number.isFinite(retryValue)?Math.max(0,Math.min(86_400_000,retryValue)):0;
      let code='RETAIL_HTTP_'+response.status;
      if(response.status===409){
        const problem=await response.json().catch(()=>null);
        if(problem?.error==='RETAIL_BASELINE_CHANGED')code='RETAIL_BASELINE_CHANGED';
      }else await response.body?.cancel().catch(()=>{});
      throw Object.assign(fail(code),{retryable:response.status===408||response.status===429||response.status>=500,retryAfter});
    }
    return response.json();
  };
}

export async function refreshRetailSnapshot(pool,request){
  const items=[];
  let publication=null,next=null;
  do{
    const query=new URLSearchParams({limit:'50'});
    if(next!==null){query.set('epoch',publication.epoch);query.set('position',String(publication.position));query.set('after',next);}
    const page=await request('/snapshot?'+query.toString());
    if(!uuid.test(page?.epoch)||!safeInt(page.position)||!Array.isArray(page.items)||page.items.length>50||
        page.next!==null&&(!string(page.next,90)||page.next===next))throw fail('RETAIL_INVALID_SNAPSHOT');
    if(publication&&(page.epoch!==publication.epoch||page.position!==publication.position))throw fail('RETAIL_BASELINE_CHANGED');
    publication={epoch:page.epoch,position:page.position};
    for(const entry of page.items)items.push(validateChange({entity:entry.entity,id:entry.id,before:null,after:entry.fields}));
    if(items.length>10_000)throw fail('RETAIL_SNAPSHOT_LIMIT');
    next=page.next;
  }while(next!==null);
  if(new Set(items.map(row=>row.entity+':'+row.id)).size!==items.length)throw fail('RETAIL_INVALID_SNAPSHOT');
  await transaction(pool,async db=>{
    const {rows:[state]}=await db.query('SELECT epoch,position,binding_ready FROM karapos_retail_cursor FOR UPDATE');
    if(!state.binding_ready)throw fail('RETAIL_BINDING_REQUIRED');
    if(state.epoch===publication.epoch&&Number(state.position)>publication.position)throw fail('RETAIL_BASELINE_CHANGED');
    for(const row of items.sort((a,b)=>a.entity.localeCompare(b.entity))){await applyWebsiteChange(db,row);await rememberSiteRow(db,row);}
    await db.query('UPDATE karapos_retail_cursor SET epoch=$1,position=$2,last_sync_at=now()',[publication.epoch,publication.position]);
  });
  return publication;
}

export async function pullRetailChanges(pool,request){
  const {rows:[state]}=await pool.query('SELECT epoch,position,binding_ready FROM karapos_retail_cursor');
  if(!state.binding_ready)throw fail('RETAIL_BINDING_REQUIRED');
  if(!state.epoch)return refreshRetailSnapshot(pool,request);
  const before=Number(state.position);
  let page;
  try{page=await request('/changes?'+new URLSearchParams({epoch:state.epoch,after:String(before),limit:'20'}));}
  catch(error){if(error.code==='RETAIL_BASELINE_CHANGED')return refreshRetailSnapshot(pool,request);throw error;}
  if(page?.epoch!==state.epoch||!safeInt(page.after)||page.after<before||typeof page.hasMore!=='boolean'||
      !Array.isArray(page.changes)||page.changes.length>20)throw fail('RETAIL_INVALID_FEED');
  let seq=before;
  for(const event of page.changes){
    if(!safeInt(event.seq)||event.seq<=seq||event.seq>page.after||!uuid.test(event.operationId)||!slug.test(event.source)||
        !Array.isArray(event.changes)||event.changes.length>512)throw fail('RETAIL_INVALID_FEED');
    event.changes.forEach(validateChange);seq=event.seq;
  }
  await transaction(pool,async db=>{
    const {rows:[actual]}=await db.query('SELECT epoch,position FROM karapos_retail_cursor FOR UPDATE');
    if(actual.epoch!==state.epoch||Number(actual.position)!==before)throw fail('RETAIL_CURSOR_MOVED');
    for(const event of page.changes){
      for(const change of [...event.changes].sort((a,b)=>a.entity.localeCompare(b.entity))){
        await applyWebsiteChange(db,change);await rememberSiteRow(db,change);
      }
      await db.query(`INSERT INTO karapos_retail_inbox(epoch,seq,operation_id,source,body) VALUES($1,$2,$3,$4,$5::jsonb)
        ON CONFLICT(epoch,seq) DO NOTHING`,[state.epoch,event.seq,event.operationId,event.source,JSON.stringify(event.changes)]);
    }
    await db.query('UPDATE karapos_retail_cursor SET position=$1,last_sync_at=now()',[page.after]);
  });
  return {epoch:page.epoch,position:page.after,hasMore:page.hasMore};
}

async function activeOperation(pool){
  const {rows:[value]}=await pool.query(`WITH candidate AS (
    SELECT o.id FROM karapos_retail_outbox o WHERE o.state IN ('pending','sending') AND o.retry_at<=now()
      AND NOT EXISTS (
        SELECT 1 FROM karapos_retail_outbox previous
        WHERE (coalesce(previous.priority_seq,previous.seq),previous.seq)<(coalesce(o.priority_seq,o.seq),o.seq)
          AND previous.state IN ('pending','sending','error','conflict')
          AND EXISTS(SELECT 1 FROM jsonb_array_elements(o.body->'changes') fresh,
              jsonb_array_elements(previous.body->'changes') old
            WHERE fresh->>'entity'=old->>'entity' AND fresh->>'id'=old->>'id' AND
              (fresh->'before'='null'::jsonb OR old->'before'='null'::jsonb OR
               (fresh->'after') ?| ARRAY(SELECT jsonb_object_keys(old->'after')))))
    ORDER BY coalesce(o.priority_seq,o.seq),o.seq LIMIT 1 FOR UPDATE OF o SKIP LOCKED
  ) UPDATE karapos_retail_outbox target SET state='sending',attempts=target.attempts+1,retry_at=now()+interval '1 minute'
    FROM candidate WHERE candidate.id=target.id RETURNING target.id,target.body,target.attempts`);
  return value;
}

export async function pushRetailChanges(pool,request,onThrottle=()=>{}){
  const operation=await activeOperation(pool);
  if(!operation)return false;
  let state='pending',detail={code:'RETAIL_TRANSPORT'},minimumRetry=0;
  try{
    const result=await request('/push',operation.body);
    if(result?.kind==='applied'&&result.operationId===operation.id&&safeInt(result.seq)){
      state='sent';detail={seq:result.seq};
    }else if(result?.kind==='conflict'&&Array.isArray(result.rows)&&result.rows.length){
      state='conflict';detail={rows:result.rows};
    }else detail={code:'RETAIL_INVALID_ACK'};
  }catch(error){
    if(error.code==='RETAIL_HTTP_429'||error.retryAfter>0){
      minimumRetry=Math.max(60_000,error.retryAfter||0);
      onThrottle(minimumRetry);
    }
    if(/^RETAIL_HTTP_4\d\d$/u.test(error.code||'')&&!error.retryable){state='error';detail={code:error.code};}
  }
  const retry=Math.max(Math.ceil(minimumRetry/1000),Math.min(900,15*2**Math.min(6,operation.attempts-1)));
  await pool.query(`UPDATE karapos_retail_outbox SET state=$3,detail=$4::jsonb,retry_at=now()+$5*interval '1 second',
    finished_at=CASE WHEN $3='pending' THEN NULL ELSE now() END WHERE id=$1 AND attempts=$2 AND state='sending'`,
    [operation.id,operation.attempts,state,JSON.stringify(detail),retry]);
  return state;
}

export async function acknowledgeRetailChanges(pool,request,position){
  const {rows}=await pool.query(`SELECT original.id FROM karapos_retail_outbox original
    LEFT JOIN karapos_retail_outbox replacement ON replacement.id=original.replacement_id
    WHERE original.resolution_at IS NOT NULL AND original.resolution_acknowledged_at IS NULL
      AND (original.replacement_id IS NULL OR replacement.state='sent') ORDER BY original.seq LIMIT 100`);
  const resolved=rows.map(row=>row.id);
  const {rows:pending}=await pool.query('SELECT entity,id,fields,receipt FROM karapos_retail_shadow_queue ORDER BY entity,id LIMIT 250');
  const items=pending.map(({entity,id,fields})=>({entity,id,fields}));
  const response=await request('/ack',{epoch:position.epoch,after:position.position,...(resolved.length?{resolved}:{}),...(items.length?{items}:{})});
  if(response?.epoch!==position.epoch||!safeInt(response.after)||response.after<position.position)throw fail('RETAIL_INVALID_ACK');
  await transaction(pool,async db=>{
    if(resolved.length)await db.query('UPDATE karapos_retail_outbox SET resolution_acknowledged_at=now() WHERE id=ANY($1::uuid[])',[resolved]);
    if(pending.length)await db.query('DELETE FROM karapos_retail_shadow_queue WHERE receipt=ANY($1::uuid[])',[pending.map(row=>row.receipt)]);
    await db.query(`UPDATE karapos_retail_cursor SET acknowledged_epoch=$1,acknowledged_position=$2 WHERE epoch=$1 AND position=$2`,[position.epoch,position.position]);
  });
  return pending.length===250;
}

export async function websiteRetailStatus(pool){
  const {rows:[status]}=await pool.query('SELECT epoch,position,last_sync_at,binding_ready FROM karapos_retail_cursor');
  const {rows:operations}=await pool.query(`SELECT id,state,attempts,created_at,finished_at,detail,body->'changes' changes
    FROM karapos_retail_outbox ORDER BY (state IN ('sent','discarded')),seq DESC LIMIT 100`);
  const {rows:incoming}=await pool.query('SELECT seq,operation_id,source,created_at,body AS changes FROM karapos_retail_inbox ORDER BY seq DESC LIMIT 30');
  const {rows:[unmapped]}=await pool.query(`SELECT count(*)::int n FROM products p
    LEFT JOIN karapos_retail_product_map m ON m.site_id=p.id WHERE m.site_id IS NULL`);
  return {...status,operations,incoming,unmapped:unmapped.n};
}

export async function reconcileRetailResolutions(pool,request,position){
  const {rows}=await pool.query(`SELECT id,body FROM karapos_retail_outbox
    WHERE state='conflict' AND retry_at<=now() ORDER BY seq LIMIT 4`);
  for(const row of rows){
    const reply=await request('/push',row.body);
    if(reply?.kind!=='applied'||reply.resolvedOriginal!==true||reply.operationId!==row.id||!safeInt(reply.head)||
      reply.head>position.position||!Array.isArray(reply.items)){
      await pool.query("UPDATE karapos_retail_outbox SET retry_at=now()+interval '45 seconds' WHERE id=$1 AND state='conflict'",[row.id]);
      continue;
    }
    const updates=reply.items.map(item=>validateChange({entity:item.entity,id:item.id,before:null,after:item.fields}));
    await transaction(pool,async db=>{
      const current=await db.query("UPDATE karapos_retail_outbox SET state='discarded',resolution_at=now(),resolution_acknowledged_at=now() WHERE id=$1 AND state='conflict' RETURNING id",[row.id]);
      if(!current.rows.length)return;
      for(const update of updates.sort((a,b)=>a.entity.localeCompare(b.entity))){await applyWebsiteChange(db,update);await rememberSiteRow(db,update);}
    });
  }
}

async function rebaseUnsentWebsiteEdits(db,entry,settled){
  if(!settled.length)return;
  const {rows}=await db.query(`SELECT id,body FROM karapos_retail_outbox
    WHERE state='pending' AND attempts=0 AND (coalesce(priority_seq,seq),seq)>($1::bigint,$2::bigint)
    ORDER BY coalesce(priority_seq,seq),seq FOR UPDATE`,[entry.priority_seq??entry.seq,entry.seq]);
  for(const row of settled){
    for(const candidate of rows){
      const change=candidate.body.changes.find(part=>part.entity===row.entity&&part.id===row.id);
      if(!change?.before)continue;
      let modified=false;
      for(const field of Object.keys(row.after)){
        if(!Object.hasOwn(change.before,field)||change.before[field]!==row.before[field])continue;
        change.before[field]=row.after[field];
        if(change.after[field]===row.after[field]){delete change.before[field];delete change.after[field];}
        delete row.before[field];
        modified=true;
      }
      if(!modified)continue;
      candidate.body.changes=candidate.body.changes.filter(part=>Object.keys(part.after).length);
      if(candidate.body.changes.length){
        candidate.body.changes.forEach(validateChange);
        await db.query('UPDATE karapos_retail_outbox SET body=$2::jsonb WHERE id=$1',[candidate.id,JSON.stringify(candidate.body)]);
      }else await db.query("UPDATE karapos_retail_outbox SET state='discarded',finished_at=now() WHERE id=$1",[candidate.id]);
      if(!Object.keys(row.before).length)break;
    }
  }
}

export async function resolveWebsiteRetail(pool,id,choice){
  if(!uuid.test(id)||!['remote','site','retry'].includes(choice))throw fail('RETAIL_RESOLUTION_FIELDS');
  return transaction(pool,async db=>{
    const {rows:[entry]}=await db.query('SELECT * FROM karapos_retail_outbox WHERE id=$1 FOR UPDATE',[id]);
    if(!entry||!states.has(entry.state))throw fail('RETAIL_OPERATION_NOT_FOUND');
    if(choice==='retry'){
      if(entry.state!=='error')throw fail('RETAIL_OPERATION_STATE');
      await db.query("UPDATE karapos_retail_outbox SET state='pending',retry_at=now(),finished_at=NULL WHERE id=$1",[id]);
      return null;
    }
    if(entry.state!=='conflict')throw fail('RETAIL_OPERATION_STATE');
    let replacement=null;
    const settled=[];
    {
      const changes=[];
      for(const row of entry.body.changes){
        if(row.before===null)throw fail('RETAIL_CREATE_CONFLICT_REVIEW');
        const remote=entry.detail.rows.find(item=>item.entity===row.entity&&item.id===row.id);
        const before={...row.before},after={...row.after};
        const accepted={},rejected={};
        for(const conflict of remote?.fields||[]){
          if(!Object.hasOwn(before,conflict.field)||!testField(conflict.field,conflict.current))throw fail('RETAIL_CONFLICT_FIELDS');
          if(choice==='remote'){accepted[conflict.field]=conflict.current;rejected[conflict.field]=after[conflict.field];}
          else before[conflict.field]=conflict.current;
          if(choice==='remote'||conflict.current===after[conflict.field]){delete before[conflict.field];delete after[conflict.field];}
        }
        if(Object.keys(accepted).length)settled.push({entity:row.entity,id:row.id,before:rejected,after:accepted});
        if(Object.keys(after).length)changes.push(validateChange({...row,before,after}));
      }
      if(changes.length){
        replacement=randomUUID();
        await db.query('INSERT INTO karapos_retail_outbox(id,body,priority_seq) VALUES($1,$2::jsonb,$3)',
          [replacement,JSON.stringify({operationId:replacement,changes}),entry.priority_seq??entry.seq]);
      }
    }
    await db.query(`UPDATE karapos_retail_outbox SET state='discarded',resolution_at=now(),replacement_id=$2 WHERE id=$1`,[id,replacement]);
    await rebaseUnsentWebsiteEdits(db,entry,settled);
    for(const row of settled){await applyWebsiteChange(db,row);await rememberSiteRow(db,row);}
    return replacement;
  });
}

export function startRetailBridge(pool,settings,transport=fetch){
  const request=createRetailTransport(settings,transport);
  let active=false,stopped=false,timer,failures=0,backoffUntil=0;
  async function run(){
    if(active||stopped||settings.exchange!==true||Date.now()<backoffUntil)return;
    clearTimeout(timer);active=true;
    let wait=settings.idleMs??45_000;
    try{
      const {rows:[before]}=await pool.query('SELECT epoch,position,binding_ready,acknowledged_epoch,acknowledged_position FROM karapos_retail_cursor');
      if(before.binding_ready){
        const pushed=await pushRetailChanges(pool,request,delay=>{backoffUntil=Date.now()+delay;wait=delay;});
        if(backoffUntil>Date.now()||settings.publish!==true){
          if(backoffUntil<=Date.now()&&pushed==='sent')wait=1_000;
          return;
        }
        const position=await pullRetailChanges(pool,request);
        await reconcileRetailResolutions(pool,request,position);
        const {rows:[need]}=await pool.query(`SELECT EXISTS(SELECT 1 FROM karapos_retail_shadow_queue) OR EXISTS(
          SELECT 1 FROM karapos_retail_outbox original LEFT JOIN karapos_retail_outbox replacement ON replacement.id=original.replacement_id
          WHERE original.resolution_at IS NOT NULL AND original.resolution_acknowledged_at IS NULL AND
          (original.replacement_id IS NULL OR replacement.state='sent')) AS pending`);
        const ack=position.epoch!==before.acknowledged_epoch||position.position!==Number(before.acknowledged_position)||need.pending;
        const more=ack&&await acknowledgeRetailChanges(pool,request,position);
        if(position.hasMore||pushed==='sent'||more)wait=1_000;
      }
      failures=0;
    }catch(error){
      wait=Math.max(error.retryAfter||0,Math.min(900_000,wait*2**Math.min(4,failures++)));
      if(error.code==='RETAIL_HTTP_429')wait=Math.max(wait,60_000);
      backoffUntil=Date.now()+wait;
      console.warn('RETAIL BRIDGE RETRY', /^RETAIL_[A-Z0-9_]+$/u.test(error?.code||'')?error.code:'RETAIL_UNAVAILABLE');
    }finally{
      active=false;
      if(!stopped&&settings.exchange===true){
        timer=setTimeout(run,Math.max(wait,backoffUntil-Date.now()+10));
        timer.unref?.();
      }
    }
  }
  void run();
  return {wake:()=>void run(),stop(){stopped=true;clearTimeout(timer);}};
}
