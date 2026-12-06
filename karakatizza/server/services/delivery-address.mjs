const publicOrigin = 'https://karakatizza.com';
const localCity = /^(миколаїв|николаев|mykolaiv)$/iu;
const streetAliases = new Map([
  ['лазурная', 'Лазурна'],
  ['космонавтов', 'Космонавтів'],
  ['озерная', 'Озерна'],
  ['озёрная', 'Озерна'],
  ['богоявленский', 'Богоявленський'],
  ['центральный', 'Центральний'],
  ['советская', 'Соборна'],
  ['радянська', 'Соборна'],
]);

const streetTypes = new Map([
  ['вулиця','вулиця'],['вул','вулиця'],['улица','вулиця'],['ул','вулиця'],
  ['проспект','проспект'],['просп','проспект'],['пр','проспект'],
  ['провулок','провулок'],['пров','провулок'],['переулок','провулок'],['пер','провулок'],
]);
const canonicalStreet = name => (streetAliases.get(name)??name).toLocaleLowerCase('uk-UA');

function streetParts(value) {
  const words = value.trim().toLocaleLowerCase('uk-UA').split(/\s+/u);
  const first = streetTypes.get(words[0].replace(/\.$/u,''));
  if (first) return {name:words.slice(1).join(' '),type:first};
  const last = streetTypes.get(words.at(-1).replace(/\.$/u,''));
  return {name:(last?words.slice(0,-1):words).join(' '),type:last};
}

export function parseLookup(input) {
  const {city,street,house} = input ?? {};
  if (![city,street,house].every(value=>typeof value==='string')) return null;
  const {name,type} = streetParts(street);
  const number = house.trim();
  if (!localCity.test(city.trim()) || !/^[\p{L}\p{M}\d .’'–-]{1,120}$/u.test(name) || !/\p{L}/u.test(name) ||
      !/^\d{1,5}(?:\s*[/-]\s*\d{1,4})?(?:\s*-?\s*\p{L})?$/u.test(number)) return null;
  return {street:canonicalStreet(name),house:number,city:'Миколаїв',type};
}

const houseKey=value=>String(value??'').replace(/\s+|-(?=\p{L}$)/gu,'').toLocaleLowerCase('uk-UA');

export function exactBuilding(rows, query) {
  if (!Array.isArray(rows)) return null;
  const matches = rows.flatMap(row=>{
    const address = row.address;
    const road = address?.road ?? address?.pedestrian ?? address?.residential;
    const city = address?.city ?? address?.town ?? address?.municipality;
    const lat = Number(row.lat), lng = Number(row.lon);
    if (!road || !localCity.test(city??'') || !/^миколаївська область$/iu.test(address?.state??'') ||
        !(row.category==='building' || row.addresstype==='building' ||
          (row.addresstype==='house' && row.osm_type==='node')) ||
        address?.country_code!=='ua' || houseKey(address.house_number)!==houseKey(query.house) ||
        !lat || !lng || Math.abs(lat)>90 || Math.abs(lng)>180) return [];
    const {name,type}=streetParts(road);
    if (canonicalStreet(name)!==query.street||(query.type&&query.type!==type)) return [];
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
      street:[query.house,query.street,query.type].filter(Boolean).join(' '),city:query.city,
      state:'Миколаївська область','accept-language':'uk'}).toString();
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
