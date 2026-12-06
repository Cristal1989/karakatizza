import { getRouteDistanceKm } from './deliveryService';

const api = import.meta.env?.VITE_API_URL || 'https://karakatizza-production.up.railway.app';
const key = 'kara-delivery-draft-283';
const draftLifetime = 45 * 60_000;
const quoteLifetime = 10 * 60_000;
export const emptyDelivery = {city:'Миколаїв',street:'',house:'',entrance:'',floor:'',apartment:'',raw:''};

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

export async function quoteDelivery(address,shop,signal) {
  const {city,street,house}=address;
  if(![city,street,house].every(part=>part?.trim())) throw Error('address_incomplete');
  const response=await fetch(api+'/api/delivery/geocode',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({city,street,house}),signal});
  if(!response.ok) throw Error('address_not_verified');
  const {address:match}=await response.json();
  if(!match||![match.lat,match.lng].every(Number.isFinite)||!match.street||!match.city||!match.house) throw Error('address_not_verified');
  const distanceKm=await getRouteDistanceKm(match.lat,match.lng,shop,signal);
  if(!Number.isFinite(distanceKm)||distanceKm<=0) throw Error('route_unverified');
  return {key:routeKey(address,shop),until:Date.now()+quoteLifetime,distanceKm,coordinates:{lat:match.lat,lng:match.lng},
    resolvedAddress:[match.city,match.street,match.house].join(', ')};
}
