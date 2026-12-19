import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { buildOnlineOrder, normalizeFulfillment, SnapshotFailure } from './online-order-snapshot.mjs';

const tenant='karakatytsia';
const source='karakatytsia-web';
const keyFormat=/^[A-Za-z0-9_-]{43}$/u;
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

export async function initOnlineRelay(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS karapos_checkout_requests (
    request_id UUID PRIMARY KEY, request_hash TEXT NOT NULL, order_id INTEGER UNIQUE REFERENCES orders(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS karapos_online_outbox (
    order_id INTEGER PRIMARY KEY REFERENCES orders(id), snapshot TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending','sent','held')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts>=0),
    retry_at TIMESTAMPTZ NOT NULL DEFAULT now(), failure_code TEXT, acknowledged_at TIMESTAMPTZ,
    CHECK ((state='pending')=(snapshot IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS karapos_online_pending ON karapos_online_outbox(retry_at, order_id) WHERE state='pending';
  ALTER TABLE karapos_online_outbox ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
  UPDATE karapos_online_outbox SET expires_at=least((snapshot::jsonb->>'createdAt')::timestamptz,now())+interval '168 hours'
    WHERE state='pending' AND expires_at IS NULL;
  CREATE INDEX IF NOT EXISTS karapos_online_expiry ON karapos_online_outbox(expires_at,order_id) WHERE state='pending';
  CREATE TABLE IF NOT EXISTS karapos_telegram_outbox (
    order_id INTEGER PRIMARY KEY REFERENCES orders(id), message TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    retry_at TIMESTAMPTZ NOT NULL DEFAULT now(), sent_at TIMESTAMPTZ,
    CHECK ((sent_at IS NULL)=(message IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS karapos_telegram_pending ON karapos_telegram_outbox(retry_at,order_id) WHERE sent_at IS NULL;
  CREATE TABLE IF NOT EXISTS karapos_online_migrations(version INTEGER PRIMARY KEY);
  INSERT INTO karapos_online_migrations VALUES(1) ON CONFLICT DO NOTHING;`);
  await migrateOnlineRelay2(pool);
}

export async function migrateOnlineRelay2(pool){
  const {rows}=await pool.query('SELECT 1 FROM public.karapos_online_migrations WHERE version=2');
  if(!rows.length)await pool.query(await readFile(new URL('./online-relay-2.sql',import.meta.url),'utf8'));
}

export async function onlineRelayReady(pool){
  const {rows:[check]}=await pool.query("SELECT to_regclass('karapos_online_migrations') IS NOT NULL AS present");
  if(!check?.present)return false;
  const {rows:[row]}=await pool.query('SELECT 1 AS ready FROM karapos_online_migrations WHERE version=1');
  return Boolean(row?.ready);
}

export async function expireWebsiteOutbox(pool){
  const result=await pool.query(`WITH expired AS (
    SELECT order_id FROM karapos_online_outbox WHERE (state='pending' OR retry_snapshot IS NOT NULL) AND expires_at<=now()
    ORDER BY expires_at,order_id LIMIT 500 FOR UPDATE SKIP LOCKED
  ) UPDATE karapos_online_outbox q SET state='held',snapshot=NULL,retry_snapshot=NULL,failure_code='expired_for_review'
    FROM expired WHERE q.order_id=expired.order_id`);
  return result.rowCount;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value!=='object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
}

function requestHash(checkout) {
  return createHash('sha256').update(JSON.stringify(canonical(checkout))).digest('hex');
}

function normalizePhone(phone) {
  const digits=String(phone??'').replace(/\D/g,'');
  return /^0\d{9}$/u.test(digits)?'38'+digits:digits;
}

async function reserveBonus(db,checkout) {
  const selected=checkout.telegramBonusMeta;
  if (selected?.applied!==true) return null;
  const phone=normalizePhone(checkout.phone);
  const result=await db.query(`SELECT id,gift_roll_id,gift_roll_title FROM telegram_gifts
    WHERE id=$1 AND phone_normalized=$2 AND status IN ('issued','reserved')
      AND coalesce(available_after_orders_count,0)<=(SELECT count(*) FROM orders WHERE phone_normalized=$2)
    FOR UPDATE`,[selected.giftId,phone]);
  if (!result.rows[0]) throw new SnapshotFailure('telegram_bonus_no_longer_available');
  return result.rows[0];
}

async function normalizeAccepted(db,checkout,orderId,telegram) {
  const ids=Array.isArray(checkout.items)?[...new Set(checkout.items.map(row=>row?.productId).filter(id=>typeof id==='string' && id.length<=128))]:[];
  const {rows}=await db.query(`SELECT id,name,price,old_price,category,is_visible,coalesce(promo_type,'none') AS promo_type,
    discount_offer_eligible,free_soy_sauce,free_ginger,free_wasabi FROM products WHERE id=ANY($1::text[])`,[ids]);
  const {rows:[clock]}=await db.query('SELECT now() AS at');
  const {rows:[site]}=await db.query('SELECT pickup_enabled,pickup_discount_percent FROM site_settings WHERE id=1');
  const {rows:[offerSettings]}=await db.query('SELECT is_active,discount_percent,trigger_sum FROM promotion_settings ORDER BY id LIMIT 1');
  const {rows:[giftSettings]}=await db.query('SELECT is_active,gift_product_id,trigger_sum,weekdays_only FROM gift_roll_settings ORDER BY id LIMIT 1');
  return buildOnlineOrder(checkout,{orderId,createdAt:clock.at,rows,telegram,structured:process.env.KARAPOS_RELAY_STRUCTURED==='true',
    pickupPercent:site?.pickup_enabled===false?0:Number(site?.pickup_discount_percent??5),
    offerSettings,giftSettings});
}

async function optionalCheckoutStep(db, action, marker, id){
  await db.query('SAVEPOINT optional_checkout_step');
  try{await action();}
  catch(error){
    await db.query('ROLLBACK TO SAVEPOINT optional_checkout_step');
    const code=String(error?.code??'unknown').replace(/[^a-z0-9_]/giu,'').slice(0,30);
    console.warn(marker,id,code);
  }
  await db.query('RELEASE SAVEPOINT optional_checkout_step');
}

export async function saveWebsiteCheckout(pool,checkout,saveOrder,markBonus,{capture=false,telegramMessage=null,checkAvailability=null}={}) {
  const requestId=checkout.checkoutId;
  if (typeof requestId!=='string'||!uuid.test(requestId)) throw new SnapshotFailure('invalid_checkout_id');
  const hash=requestHash(checkout);
  const db=await pool.connect();
  try {
    await db.query('BEGIN');
    const reservation=await db.query(`INSERT INTO karapos_checkout_requests (request_id,request_hash) VALUES ($1,$2)
      ON CONFLICT (request_id) DO NOTHING RETURNING request_id`,[requestId,hash]);
    if (!reservation.rows.length) {
      const {rows:[existing]}=await db.query(`SELECT order_id,request_hash FROM karapos_checkout_requests WHERE request_id=$1`,[requestId]);
      if (existing.request_hash!==hash) throw Object.assign(new SnapshotFailure('checkout_id_reused'),{orderId:existing.order_id});
      await db.query('COMMIT');
      return { order:{id:existing.order_id}, duplicated:true };
    }
    const telegram=await reserveBonus(db,checkout);
    const remoteGift=telegram?{...checkout.telegramBonusMeta,giftId:telegram.id,giftRollId:telegram.gift_roll_id,giftRollTitle:telegram.gift_roll_title}:checkout.telegramBonusMeta;
    if (checkAvailability) await checkAvailability(db, { ...checkout, telegramBonusMeta: remoteGift });
    const result=await saveOrder(db,{ ...checkout,telegramBonusMeta:remoteGift });
    const id=result.order.id;
    const fulfillment=normalizeFulfillment(checkout.fulfillment,checkout.mode);
    if(fulfillment)await optionalCheckoutStep(db,()=>db.query('UPDATE orders SET fulfillment_json=$2 WHERE id=$1',[id,JSON.stringify(fulfillment)]),
      'ORDER STRUCTURED DETAILS UNAVAILABLE',id);
    if (telegram) await markBonus(db,telegram.id);
    if(telegramMessage)await db.query('INSERT INTO karapos_telegram_outbox (order_id,message) VALUES($1,$2)',[id,telegramMessage]);
    if (capture) await optionalCheckoutStep(db,async()=>{
      let dto=null,reason=null;
      try { dto=await normalizeAccepted(db,checkout,id,telegram); }
      catch(error) {
        if (!(error instanceof SnapshotFailure)) throw error;
        reason=error.code;
      }
      await db.query(`INSERT INTO karapos_online_outbox (order_id,snapshot,state,failure_code,expires_at)
        VALUES ($1,$2,$3,$4,CASE WHEN $5::timestamptz IS NOT NULL THEN least($5::timestamptz,now())+interval '168 hours' END)`,
        [id,dto?JSON.stringify(dto):null,dto?'pending':'held',reason,dto?.createdAt??null]);
    },'KARAPOS CAPTURE FAILED AFTER SITE SAVE',id);
    await db.query('UPDATE karapos_checkout_requests SET order_id=$2 WHERE request_id=$1',[requestId,id]);
    await db.query('COMMIT');
    return { ...result,duplicated:false };
  } catch(error) {
    await db.query('ROLLBACK').catch(()=>{});
    throw error;
  } finally { db.release(); }
}

function configuration(env) {
  if (env.KARAPOS_RELAY_SEND!=='true'||!keyFormat.test(env.KARAPOS_RELAY_KEY??'')) return null;
  let origin;
  try { origin=new URL(env.KARAPOS_RELAY_URL); } catch { return null; }
  if (origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash) return null;
  return { origin:origin.origin,key:Buffer.from(env.KARAPOS_RELAY_KEY,'base64url') };
}

export async function processOnlineOutbox(pool,settings,transport=fetch) {
  const {rows}=await pool.query(`WITH eligible AS (
    SELECT order_id FROM karapos_online_outbox WHERE state='pending' AND retry_at<=now() AND expires_at>now()
    ORDER BY retry_at,order_id LIMIT 4 FOR UPDATE SKIP LOCKED
  ) UPDATE karapos_online_outbox o SET attempts=o.attempts+1,retry_at=now()+interval '2 minutes'
    FROM eligible e WHERE e.order_id=o.order_id RETURNING o.order_id,o.snapshot,o.attempts`);
  for (const row of rows) {
    let result={state:'pending',code:'transport'};
    try {
      const response=await signedRelayRequest(settings,'orders',row.snapshot,transport);
      if (response.ok) {
        const reply=await response.json();
        if (uuid.test(reply?.id??'') && ['pending','claimed','accepted','rejected','review'].includes(reply?.state)) result={state:'sent',code:null};
        else result={state:'pending',code:'invalid_ack'};
      } else {
        const held=[400,409,413,422].includes(response.status);
        result={state:held?'held':'pending',code:'http_'+response.status};
        await response.body?.cancel().catch(()=>{});
      }
    } catch { /* The durable row remains eligible for a retry. */ }
    const backoff=Math.min(900,15*2**Math.min(6,row.attempts-1));
    await pool.query(`UPDATE karapos_online_outbox SET state=$3,failure_code=$4,
      snapshot=CASE WHEN $3='pending' THEN snapshot ELSE NULL END,
      retry_snapshot=CASE WHEN $3='held' AND $4 IN ('http_400','http_422') THEN snapshot ELSE NULL END,
      retry_at=now()+$5*interval '1 second',
      acknowledged_at=CASE WHEN $3='sent' THEN now() ELSE NULL END
      WHERE order_id=$1 AND attempts=$2 AND state='pending'`,[row.order_id,row.attempts,result.state,result.code,backoff]);
  }
  return rows.length;
}

function signedRelayRequest(settings,action,body,transport=fetch) {
  const timestamp=String(Math.floor(Date.now()/1000));
  const hash=createHash('sha256').update(body).digest('hex');
  const signature=createHmac('sha256',settings.key).update([timestamp,tenant,source,hash].join('\n')).digest('hex');
  return transport(`${settings.origin}/v5/venues/${tenant}/online/sources/${source}/${action}`,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),body,headers:{
      'content-type':'application/json','x-karapos-order-timestamp':timestamp,'x-karapos-order-signature':signature,
    },
  });
}

export async function retryRetainedOnlineOrder(pool,orderId,expectedFailure) {
  if(!Number.isSafeInteger(orderId)||orderId<1||!['http_400','http_422'].includes(expectedFailure))return false;
  const result=await pool.query(`UPDATE karapos_online_outbox SET state='pending',snapshot=retry_snapshot,retry_snapshot=NULL,
    failure_code=NULL,retry_at=now() WHERE order_id=$1 AND state='held' AND failure_code=$2
    AND retry_snapshot IS NOT NULL AND acknowledged_at IS NULL AND expires_at>now()`,[orderId,expectedFailure]);
  return result.rowCount===1;
}

async function publishRelayHealth(pool,settings,env) {
  const {rows:[status]}=await pool.query(`SELECT
    count(*) FILTER(WHERE q.state='pending')::int pending,
    count(*) FILTER(WHERE q.failure_code IS NOT NULL AND q.state IN ('held','pending'))::int errors,
    count(*) FILTER(WHERE q.state='held')::int held,
    min(c.created_at) FILTER(WHERE q.state IN ('pending','held')) AS "oldestAt",
    max(q.acknowledged_at) AS "lastSuccess", now() AS "observedAt"
    FROM karapos_online_outbox q JOIN karapos_checkout_requests c ON c.order_id=q.order_id`);
  const response=await signedRelayRequest(settings,'health',JSON.stringify({...status,capture:env.KARAPOS_RELAY_CAPTURE==='true',
    send:env.KARAPOS_RELAY_SEND==='true'}));
  if(!response.ok){await response.body?.cancel().catch(()=>{});throw Error('RELAY_HEALTH_REJECTED');}
  await response.body?.cancel().catch(()=>{});
}

export function startOnlineCleanup(pool){
  let running=false;
  async function run(){
    if(running)return;
    running=true;
    try { for(let page=0;page<10;page++)if(await expireWebsiteOutbox(pool)<500)break; }
    catch(error) { console.error('KARAPOS RETENTION ERROR',String(error?.code??'unknown').replace(/[^a-z0-9_]/giu,'').slice(0,20)); }
    finally { running=false; }
  }
  const timer=setInterval(run,60*60_000);
  timer.unref?.();
  void run();
  return ()=>clearInterval(timer);
}

export function startOnlineRelay(pool,env=process.env) {
  const settings=configuration(env);
  const health=env.KARAPOS_RELAY_HEALTH==='true'&&configuration({...env,KARAPOS_RELAY_SEND:'true'});
  if (!settings&&!health) return ()=>{};
  let running=false;
  let nextHealth=0;
  const tick=async()=>{
    if (running) return;
    running=true;
    let sent=0;
    try { if(settings) sent=await processOnlineOutbox(pool,settings); }
    catch(error) { console.error('KARAPOS RELAY DATABASE ERROR',String(error?.code??'unknown').replace(/[^a-z0-9_]/giu,'').slice(0,20)); }
    try{
      if(health&&(Date.now()>=nextHealth||sent)){
        nextHealth=Date.now()+5*60_000;
        await publishRelayHealth(pool,health,env);
      }
    }catch{console.warn('KARAPOS RELAY HEALTH UNAVAILABLE');}
    finally { running=false; }
  };
  const timer=setInterval(tick,30_000);
  if(health)void tick();
  timer.unref?.();
  return ()=>clearInterval(timer);
}

export async function processTelegramOutbox(pool,send){
  const {rows}=await pool.query(`WITH eligible AS (
    SELECT order_id FROM karapos_telegram_outbox WHERE sent_at IS NULL AND retry_at<=now()
    ORDER BY retry_at,order_id LIMIT 4 FOR UPDATE SKIP LOCKED
  ) UPDATE karapos_telegram_outbox o SET attempts=o.attempts+1,retry_at=now()+interval '2 minutes'
    FROM eligible e WHERE e.order_id=o.order_id RETURNING o.order_id,o.message,o.attempts`);
  for(const row of rows){
    let acknowledged=false;
    try { acknowledged=await send(row.order_id,row.message)===true; } catch { /* Retry independently of KaraPOS. */ }
    if(acknowledged)await pool.query(`UPDATE karapos_telegram_outbox SET sent_at=now(),message=NULL
      WHERE order_id=$1 AND attempts=$2 AND sent_at IS NULL`,[row.order_id,row.attempts]);
    else await pool.query(`UPDATE karapos_telegram_outbox SET retry_at=now()+$3*interval '1 second'
      WHERE order_id=$1 AND attempts=$2 AND sent_at IS NULL`,[row.order_id,row.attempts,Math.min(900,15*2**Math.min(6,row.attempts-1))]);
  }
  return rows.length;
}

export function startTelegramRelay(pool,send){
  let running=false;
  const timer=setInterval(async()=>{
    if(running)return;
    running=true;
    try { await processTelegramOutbox(pool,send); }
    catch { console.warn('ORDER TELEGRAM QUEUE UNAVAILABLE'); }
    finally { running=false; }
  },3000);
  timer.unref?.();
  return ()=>clearInterval(timer);
}
