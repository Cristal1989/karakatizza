const productId = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/u;
const count = value => Number.isInteger(value) && value >= 0 && value <= 999;
const giftCodes = {
  campaign: { code: '2plus1', label: '2 оплачені + 1 у подарунок' },
  telegram: { code: 'telegram-bonus', label: 'Бонус Telegram' },
  welcome: { code: 'website-gift', label: 'Подарунок сайту' },
  offer: { code: 'website-offer', label: 'Знижка сайту' },
};

export class SnapshotFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}

const fail = code => { throw new SnapshotFailure(code); };

const cents = input => {
  const amount = /^(\d{1,10})(?:\.(\d{1,2})0*)?$/u.exec(String(input));
  if (!amount) fail('invalid_amount');
  const [, whole, fraction = ''] = amount;
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
};

function clean(value, max, multiline = false) {
  const source = String(value ?? '');
  const filtered = multiline ? source.replace(/\p{Cc}/gu, char => ['\r','\n','\t'].includes(char) ? char : ' ') : source.replace(/\p{Cc}/gu, ' ');
  const result = filtered.trim();
  if (result.length > max) fail('field_too_long');
  return result || null;
}

export function normalizeFulfillment(value, mode) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return null;
  const field=(key,max)=>typeof value[key]==='string'?clean(value[key].slice(0,max),max):null;
  const date=typeof value.date==='string'?value.date.trim():null;
  const checked=date&&/^\d{4}-\d\d-\d\d$/u.test(date)?new Date(date+'T00:00:00.000Z'):null;
  const timeText=field('timeText',80);
  const time=timeText?.match(/^([01]?\d|2[0-3])\s*[:., ]\s*([0-5]\d)$/u);
  const requestedDate=checked&&Number.isFinite(+checked)&&checked.toISOString().slice(0,10)===date?date:null;
  return {
    city:mode==='delivery'?field('city',100):null,street:mode==='delivery'?field('street',160):null,
    house:mode==='delivery'?field('house',35):null,entrance:mode==='delivery'?field('entrance',35):null,
    floor:mode==='delivery'?field('floor',35):null,apartment:mode==='delivery'?field('apartment',35):null,
    date:requestedDate,time:time?time[1].padStart(2,'0')+':'+time[2]:null,timeText,
  };
}

function quantity(value) {
  if (!count(value)) fail('invalid_quantity');
  return value;
}

function line(externalItemId, name, quantity, unitPrice, kind='item', promotion=null) {
  const label=clean(name,240);
  if (typeof externalItemId!=='string'||!productId.test(externalItemId) || !label || !quantity) fail('invalid_product');
  return { externalItemId, name:label, quantity, unitPrice, kind, promotion };
}

function lineCounts(row) {
  const paid = quantity(row.paidQuantity), free = quantity(row.freeQuantity);
  if (!paid && !free || quantity(row.quantity) !== paid + free || cents(row.lineTotal) !== cents(row.price) * paid) fail('line_totals');
  return {paid, free};
}

const belongsTo = (category, names) => names.includes(String(category ?? '').toLocaleLowerCase('uk-UA'));
const roll = category => belongsTo(category,['rolls','роллы']);
const maki = category => belongsTo(category,['maki','маки']);
const set = category => belongsTo(category,['sets','сеты']);
const excludedPickup = category => belongsTo(category,['drinks','напої','напитки','extras','додатково','дополнительно']);
const giftWeekday = date => ['Mon','Tue','Wed','Thu'].includes(new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Kyiv',weekday:'short'}).format(date));
const offerLabel = row => clean(row.discountLabel,160) || giftCodes.offer.label;

export function buildOnlineOrder(checkout, { orderId, createdAt, rows, telegram, pickupPercent, offerSettings, giftSettings, structured=false }) {
  if (checkout.karaPosVersion !== 1 || !Array.isArray(checkout.items) || !checkout.items.length) fail('unsupported_checkout');
  if (!['pickup','delivery'].includes(checkout.mode)) fail('invalid_receive_type');
  if (!Number.isSafeInteger(Number(orderId)) || Number(orderId) < 1 || !(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) fail('invalid_order_identity');
  const products = new Map(rows.map(row=>[row.id,row]));
  const lines = [];
  let offerCount=0, siteGiftCount=0, telegramCount=0, pickupBase=0, offerBase=0, siteGiftBase=0;
  let promoPresent=false;
  const freeCondiments={soy:0,ginger:0,wasabi:0};
  for (const detail of checkout.items) {
    const {paid,free}=lineCounts(detail);
    const unit=cents(detail.price);
    if (detail.isTelegramGift === true) {
      if (!telegram || ++telegramCount !== 1 || paid !== 0 || free !== 1 || unit !== 0) fail('unconfirmed_telegram_bonus');
      const normalized=String(telegram.gift_roll_title||'').trim().normalize('NFC').replace(/\s+/gu,' ').toLocaleLowerCase('uk-UA');
      const promotion=['кампай','рол кампай','подарунок рол кампай'].includes(normalized)?
        {...giftCodes.telegram,code:'promo:telegram-bonus:kampai'}:giftCodes.telegram;
      lines.push(line(telegram.gift_roll_id,telegram.gift_roll_title,1,0,'gift',promotion));
      continue;
    }
    const product=products.get(detail.productId);
    if (!product?.is_visible) fail('catalog_product_unavailable');
    const price=cents(product.price);
    if (detail.isGiftRoll === true) {
      if (!giftSettings?.is_active || giftSettings.gift_product_id!==product.id || ++siteGiftCount!==1 || paid!==0 || free!==1 || unit!==0 ||
          giftSettings.weekdays_only && !giftWeekday(createdAt)) fail('unconfirmed_site_gift');
      promoPresent=true;
      lines.push(line(product.id,product.name,1,0,'gift',giftCodes.welcome));
      continue;
    }
    if (!paid) fail('invalid_paid_line');
    if (detail.isDiscountOffer === true) {
      const percentage=Number(offerSettings?.discount_percent);
      if (!offerSettings?.is_active || !product.discount_offer_eligible || ++offerCount!==1 || paid!==1 || free!==0 ||
          percentage<=0 || percentage>100 || unit!==Math.round(price/100*(1-percentage/100))*100) fail('unconfirmed_site_discount');
      lines.push(line(product.id,product.name,paid,unit,'item',{...giftCodes.offer,label:offerLabel(detail)}));
      promoPresent=true;
      continue;
    }
    if (unit!==price) fail('website_price_changed');
    if (free && (product.promo_type!=='2plus1' || free!==Math.floor(paid/2))) fail('unconfirmed_product_promo');
    const sale=product.old_price!==null && cents(product.old_price)>price;
    if (free || sale) promoPresent=true;
    if (!sale && !excludedPickup(product.category)) pickupBase+=paid*unit;
    if (!free && product.promo_type==='none' && roll(product.category)) offerBase+=paid*unit;
    siteGiftBase+=paid*unit;
    lines.push(line(product.id,product.name,paid,unit,'item',sale ? { code:'website-sale-price', label:'Акційна ціна сайту' } : null));
    if (free) lines.push(line(product.id,product.name,free,0,'gift',giftCodes.campaign));
    if (roll(product.category) || maki(product.category)) {
      freeCondiments.soy+=paid; freeCondiments.ginger+=paid; freeCondiments.wasabi+=paid;
    }
    if (set(product.category)) {
      freeCondiments.soy+=paid*Number(product.free_soy_sauce || 0);
      freeCondiments.ginger+=paid*Number(product.free_ginger || 0);
      freeCondiments.wasabi+=paid*Number(product.free_wasabi || 0);
    }
  }
  if (offerCount && offerBase<cents(offerSettings.trigger_sum) ||
      siteGiftCount && siteGiftBase<cents(giftSettings.trigger_sum)) fail('promotion_threshold');

  const addOn = (id, name, units, unitPrice, promotion) => {
    if (units) lines.push(line('addon:'+id,name,units,unitPrice,promotion?'gift':'item',promotion||null));
  };
  const regular=quantity(checkout.regularSticksCount),training=quantity(checkout.trainingSticksCount);
  if (cents(checkout.sticksExtraPrice)!==training*200) fail('sticks_totals');
  addOn('regular-sticks','Палички звичайні',regular,0);
  addOn('training-sticks','Палички навчальні',training,200);
  const extras=checkout.condiments;
  let condimentTotal=0;
  for (const [category,id,title,totalField,extraField,unitPrice] of [
    ['soy','soy-sauce','Соєвий соус','soySauceCount','extraSoyCount',1500],
    ['ginger','ginger','Імбир','gingerCount','extraGingerCount',1500],
    ['wasabi','wasabi','Васабі','wasabiCount','extraWasabiCount',1000],
  ]) {
    const all=quantity(extras?.[totalField]),extra=quantity(extras?.[extraField]);
    if (extra!==Math.max(0,all-freeCondiments[category])) fail('condiment_quantities');
    addOn(id,title,all-extra,0,{code:'included-condiment',label:'Входить у замовлення'});
    addOn(id,title,extra,unitPrice);
    condimentTotal+=extra*unitPrice;
  }
  if (cents(extras?.extraPrice)!==condimentTotal) fail('condiment_totals');

  const subtotal=lines.reduce((sum,row)=>sum+row.quantity*row.unitPrice,0);
  const discount=cents(checkout.pickupDiscount);
  const expectedPickup=checkout.mode==='pickup' && !promoPresent?Math.round(pickupBase/100*pickupPercent/100)*100:0;
  if (discount!==expectedPickup) fail('unconfirmed_pickup_discount');
  const delivery=cents(checkout.deliveryFee),total=cents(checkout.totalPrice);
  if (delivery!==0 || subtotal-discount+delivery!==total) fail('checkout_total');
  const method=checkout.paymentMethod==='card'?'online':checkout.paymentMethod==='bank_transfer'?'card':checkout.paymentMethod==='cash'?'cash':'unknown';
  const address=clean([checkout.resolvedAddress||checkout.address,checkout.entrance&&'Під’їзд: '+checkout.entrance].filter(Boolean).join('\n'),480,true);
  // The existing checkout takes a free-text time with no date. Preserve it without constructing a timestamp.
  const fields=structured?normalizeFulfillment(checkout.fulfillment,checkout.mode):null;
  const fulfillment=fields?{...fields,comment:clean(checkout.comment,500,true)}:null;
  const comment=clean([checkout.needExactTime&&checkout.exactTime&&'Бажаний час: '+checkout.exactTime,
    checkout.paymentMethod==='bank_transfer'&&'Обрано оплату переказом на картку',checkout.comment].filter(Boolean).join('\n'),500,true);
  const externalId=String(orderId);
  const order={ externalId,number:externalId,createdAt:createdAt.toISOString(),receiveType:checkout.mode,
    customer:{name:clean(checkout.name,160),phone:clean(checkout.phone,40),address,requestedAt:null,comment,
      ...(fulfillment?{fulfillment}:{})},
    payment:{method,status:'unconfirmed'},lines,subtotal,discount,delivery,total };
  if (Buffer.byteLength(JSON.stringify(order))>65_536) fail('relay_payload_too_large');
  return order;
}
