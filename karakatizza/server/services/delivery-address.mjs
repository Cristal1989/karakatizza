const publicOrigin = 'https://karakatizza.com';
const localCity = /^(миколаїв|николаев|mykolaiv)$/iu;
const streetAliases = new Map([
  ['космонавтов', 'Космонавтів'],
  ['советская', 'Соборна'],
  ['радянська', 'Соборна'],
]);

function streetKey(name) {
  const type='(?:вулиця|вул\\.?|улица|ул\\.?|проспект|просп\\.?|провулок|пров\\.?|переулок|пер\\.?)';
  return name.trim().replace(new RegExp('^'+type+'\\s+|\\s+'+type+'$','giu'),'').toLocaleLowerCase('uk-UA');
}

export function parseLookup(input) {
  const {city,street,house} = input ?? {};
  if (![city,street,house].every(value=>typeof value==='string')) return null;
  const name = streetKey(street);
  const number = house.trim();
  if (!localCity.test(city.trim()) || !/^[\p{L}\p{M}\d .’'–-]{1,120}$/u.test(name) || !/\p{L}/u.test(name) ||
      !/^\d{1,5}(?:[/-]\d{1,4})?\s?[\p{L}]?$/u.test(number)) return null;
  return {street:streetKey(streetAliases.get(name)??name),house:number,city:'Миколаїв'};
}

const houseKey=value=>String(value??'').replace(/\s+/gu,'').toLocaleLowerCase('uk-UA');

export function exactBuilding(rows, query) {
  if (!Array.isArray(rows)) return null;
  const matches = rows.flatMap(row=>{
    const address = row.address;
    const road = address?.road ?? address?.pedestrian ?? address?.residential;
    const city = address?.city ?? address?.town ?? address?.municipality;
    const lat = Number(row.lat), lng = Number(row.lon);
    if (!road || !localCity.test(city??'') || !/^миколаївська область$/iu.test(address?.state??'') ||
        address?.country_code!=='ua' || houseKey(address.house_number)!==houseKey(query.house) ||
        streetKey(road)!==streetKey(query.street) || !Number.isFinite(lat) || !Number.isFinite(lng)) return [];
    return [{city:query.city,street:road,house:address.house_number,lat,lng}];
  });
  const unique=new Map(matches.map(match=>[`${match.lat},${match.lng}`,match]));
  return unique.size===1 ? unique.values().next().value : null;
}

export function deliveryGeocoder({transport=fetch, clock=Date.now, endpoint=process.env.DELIVERY_GEOCODER_URL ??
  'https://nominatim.openstreetmap.org/search'} = {}) {
  const cache=new Map();
  let nextRequest=0;
  return async input=>{
    const query=parseLookup(input);
    if(!query) return {status:400,code:'address_incomplete'};
    const key=JSON.stringify(query);
    const now=clock();
    const previous=cache.get(key);
    if(previous && previous.until>now) return previous.result;
    if(now<nextRequest) return {status:429,code:'search_busy'};
    nextRequest=now+1100;
    const url=new URL(endpoint);
    url.search=new URLSearchParams({format:'jsonv2',addressdetails:'1',limit:'5',countrycodes:'ua',
      street:`${query.house} ${query.street}`,city:query.city,state:'Миколаївська область','accept-language':'uk'}).toString();
    let result;
    try{
      const response=await transport(url,{headers:{'User-Agent':`Karakatizza delivery (${publicOrigin})`,Referer:publicOrigin+'/'},
        signal:AbortSignal.timeout(6500),redirect:'error'});
      if(!response.ok) return {status:503,code:'search_unavailable'};
      const exact=exactBuilding(await response.json(),query);
      result=exact?{status:200,address:exact}:{status:404,code:'address_not_verified'};
    }catch{
      return {status:503,code:'search_unavailable'};
    }
    for(const [id,value] of cache) if(value.until<=now) cache.delete(id);
    if(cache.size>=100) cache.delete(cache.keys().next().value);
    cache.set(key,{until:now+10*60_000,result});
    return result;
  };
}
