import { getRouteDistanceKm } from './deliveryService';
import { SHOP_LOCATION } from '../config/deliveryConfig';

const api = import.meta.env?.VITE_API_URL || 'https://karakatizza-production.up.railway.app';
export const deliveryDataUrl = api+'/api/delivery/address-data';
const key = 'kara-delivery-draft-283';
const draftLifetime = 45 * 60_000;
const quoteLifetime = 10 * 60_000;
export const emptyDelivery = {city:SHOP_LOCATION.city,street:'',house:'',entrance:'',floor:'',apartment:'',raw:''};

export function splitDeliveryLine(value) {
  const line = value.trim();
  const match = /^(.+?)[\s,]+(?:(?:буд|д)\.\s*)?(\d{1,5}(?:\s*[/‑–-]\s*\d{1,4})?(?:\s*[‑–-]?\s*\p{L})?)$/iu.exec(line);
  if (!match || !/\p{L}/u.test(match[1])) return {street:line,house:''};
  return {street:match[1].trim(),house:match[2].replace(/\s+/gu,'').toLocaleUpperCase('uk-UA')};
}

export function deliveryCheckHint(code) {
  if (code === 'search_busy') return 'Зачекайте кілька секунд і спробуйте знову.';
  if (code === 'search_unavailable') return 'Пошук адрес тимчасово недоступний. Можна оформити замовлення й уточнити умови з оператором.';
  if (code === 'route_unverified') return 'Адресу знайдено. Маршрут і вартість доставки уточнить оператор.';
  if (code === 'address_incomplete') return 'Вкажіть вулицю та номер будинку.';
  if (code === 'street_not_found') return 'Вулицю не знайдено. Перевірте назву або залиште адресу для уточнення оператором.';
  if (code === 'house_not_mapped') return 'Вулицю знайдено, будинку з таким номером немає на карті. Адресу уточнить оператор.';
  if (code === 'choose_street') return 'Оберіть вулицю зі списку.';
  if (code === 'choose_building') return 'Оберіть правильний будинок або залиште адресу для уточнення.';
  if (code === 'address_choice_expired') return 'Повторіть пошук за поточною адресою.';
  return '';
}

export function replaceDeliveryAddress(previous, address) {
  const addressKey = value => [value.city,value.street,value.house].map(part=>part.trim().toLocaleLowerCase('uk-UA')).join('\n');
  return addressKey(previous)===addressKey(address) ? address : {...address,entrance:'',floor:'',apartment:''};
}

export function readDeliveryDraft() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key));
    if(saved?.until > Date.now() && saved.address) return {...emptyDelivery,...saved.address};
    sessionStorage.removeItem(key);
  } catch { /* The in-memory draft works when storage is unavailable. */ }
  return {...emptyDelivery};
}

export function saveDeliveryDraft(address) {
  try {
    if (addressLine(address)) sessionStorage.setItem(key, JSON.stringify({address,until:Date.now()+draftLifetime}));
    else sessionStorage.removeItem(key);
  } catch { /* The in-memory draft works when storage is unavailable. */ }
}

export function addressLine(address) {
  return [address.street,address.house].some(p=>p?.trim())?
    [address.city,[address.street,address.house].filter(v=>v?.trim()).join(' ')].filter(p=>p?.trim()).join(', ').trim():
    address.raw?.trim()||'';
}

export function routeKey(address, shop) {
  return JSON.stringify([address.city,address.street,address.house,shop.lat,shop.lng].map(value=>String(value||'').trim().toLowerCase()));
}

export function usableQuote(quote,address,shop) {
  return quote?.key===routeKey(address,shop)&&quote.until>Date.now()?quote:null;
}

export async function quoteDelivery(address,shop,signal,selection) {
  const {city,street,house}=address;
  if(![city,street,house].every(part=>part?.trim())) throw Error('address_incomplete');
  const response=await fetch(api+'/api/delivery/geocode',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({city,street,house,...(selection?{selection}:{})}),signal}).catch(()=>{throw Error('search_unavailable');});
  if(!response.ok) {
    if(response.status===429) throw Error('search_busy');
    if(response.status>=500) throw Error('search_unavailable');
    const body=await response.json().catch(()=>null);
    const error=Error(body?.code||'address_not_verified');
    if(response.status===409&&Array.isArray(body?.choices))error.choices=body.choices;
    throw error;
  }
  const {address:match}=await response.json();
  if(!match||![match.lat,match.lng].every(Number.isFinite)||!match.street||!match.city||!match.house) throw Error('address_not_verified');
  const distanceKm=await getRouteDistanceKm(match.lat,match.lng,shop,signal).catch(()=>{
    throw Error('route_unverified');
  });
  if(!Number.isFinite(distanceKm)||distanceKm<=0) throw Error('route_unverified');
  return {key:routeKey(address,shop),until:Date.now()+quoteLifetime,distanceKm,coordinates:{lat:match.lat,lng:match.lng},
    confirmedAddress:{city:match.city,street:match.street,house:match.house},selection,
    resolvedAddress:[match.city,match.street,match.house].join(', ')};
}
