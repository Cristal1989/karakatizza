import { createHash } from 'node:crypto';

const kinds = new Map(Object.entries({
  'вулиця':'street','вул':'street','ул':'street','улица':'street',
  'провулок':'lane','пров':'lane','переулок':'lane','переул':'lane','пер':'lane',
  'проспект':'avenue','просп':'avenue','пр':'avenue','пр-т':'avenue',
  'площа':'square','площадь':'square','пл':'square',
  'бульвар':'boulevard','бульв':'boulevard','бул':'boulevard',
  'проїзд':'drive','проезд':'drive','пр-д':'drive','шосе':'highway','шоссе':'highway',
  'узвіз':'descent','спуск':'descent','набережна':'embankment','набережная':'embankment',
  'тупик':'dead-end',"в'їзд":'entry','виїзд':'exit','виїзди':'exit','кілометр':'kilometre','км':'kilometre',
}));

const givenNames = [
  'адам','адама','александра','алексея','анатолія','анатолия','андрія','андрея','антоніни','аркадія','аркадия',
  'артема','богдана','бориса','вадима','валентина','валентини','василя','василия','віктора','виктора','віталія','виталия',
  'володимира','владимира','владислава','всеволода','галини','галины','геннадія','геннадия','георгія','георгия',
  'григорія','григория','даниїла','данила','дениса','дмитра','дмитрия','євгена','євгенія','евгения','евгена',
  'єлизавети','зої','ивана','игоря','ильи','інни','івана','ігоря','іллі','ірини','ирины','катерини','екатерины',
  'костянтина','константина','лесі','леси','леоніда','леонида','льва','людмили','людмилы','максима','марії','марии',
  'марка','матвія','матвея','микити','мікіти','никиты','миколи','николая','михайла','михаила','надії','надежды',
  'олега','олександра','олексія','олекси','олени','елены','ольги','остапа','павла','петра','пилипа','филиппа','платона',
  'романа','святослава','семена','сергія','сергея','софії','степана','тараса','тетяни','татьяны',
  'федора','юлії','юлии','юрія','юрия','якова','ярослава','адмірала','адмирала','генерала','полковника','академіка',
];
const given = new Set(givenNames);

function fold(value) {
  return value.normalize('NFKC').toLocaleLowerCase('uk-UA').replace(/[’‘ʼ`]/gu,"'")
    .replace(/[‐‑‒–—−]/gu,'-').replace(/ё/gu,'е').trim();
}

function cleanName(value) {
  return value.replace(/[.«»„“”"-]/gu,' ').replace(/\s+/gu,' ').trim();
}

export function streetParts(value) {
  const normalized = fold(value);
  const place = /\(([^()]+)\)\s*$/u.exec(normalized);
  const words = (place ? normalized.slice(0,place.index) : normalized).trim().split(/\s+/u);
  const kind = word => kinds.get(word.replace(/[.,]$/u,''));
  const first = kind(words[0]);
  const last = kind(words.at(-1));
  const name = cleanName((words.length>1 && first ? words.slice(1) : words.length>1 && last ? words.slice(0,-1) : words).join(' '));
  return {name,kind:first??last,locality:place?cleanName(place[1]):''};
}

const cyrillicSuffix = new Map(Object.entries({a:'а',b:'в',c:'с',e:'е',h:'н',k:'к',m:'м',o:'о',p:'р',t:'т',x:'х',y:'у'}));
export function houseNumber(value) {
  const number = fold(value).replace(/\s+/gu,'').replace(/-(?=\p{L}$)/gu,'');
  if (!/^\d{1,5}(?:[/-]\d{1,4})?\p{L}?$/u.test(number)) return '';
  return number.replace(/\p{L}$/u,suffix=>cyrillicSuffix.get(suffix)??suffix);
}

function insert(index,key,value) {
  const entries = index.get(key);
  if (entries) entries.push(value);
  else index.set(key,[value]);
}

function oneEdit(left,right) {
  if (Math.abs(left.length-right.length)>1) return false;
  if (left.length>right.length) [left,right]=[right,left];
  let start=0;
  while (start<left.length && left[start]===right[start]) start++;
  if (left.length!==right.length) return left.slice(start)===right.slice(start+1);
  if (left.slice(start+1)===right.slice(start+1)) return true;
  return left[start]===right[start+1] && left[start+1]===right[start] && left.slice(start+2)===right.slice(start+2);
}

function distinct(entries) {
  return [...new Map(entries.map(entry=>[entry.id,entry])).values()];
}

function closeToBuilding(node,building) {
  const lat = (node.lat-building.lat)*111195;
  const lng = (node.lng-building.lng)*111195*Math.cos(building.lat*Math.PI/180);
  return lat*lat+lng*lng<=30*30;
}

export function createDeliveryDirectory(registry,osm) {
  const cities=new Set([registry.city,...registry.cityAliases].map(fold));
  const names=new Map();
  const officialNames=new Map();
  const mappedStreets=new Map();
  const buildings=new Map();
  const entries=new Map();

  function addLabels(entry,value,official=false) {
    const {name,kind}=streetParts(value);
    if (!name) return;
    const record={entry,kind:kind??entry.type};
    insert(names,name,record);
    if(official)insert(officialNames,name,record);
    const words=name.split(' ');
    let prefix=0;
    while(prefix<words.length-1&&given.has(words[prefix])) {
      insert(names,[words[prefix][0],...words.slice(prefix+1)].join(' '),record);
      prefix++;
    }
    if(prefix)insert(names,words.slice(prefix).join(' '),record);
  }

  for (const street of registry.streets) {
    const entry={...street,localityKey:cleanName(fold(street.locality))};
    entries.set(entry.id,entry);
    addLabels(entry,entry.name,true);
    for (const [alias] of entry.aliases) addLabels(entry,alias);
  }

  function candidates(index,query) {
    return distinct((index.get(query.name)??[])
      .filter(row=>(!query.kind||row.kind===query.kind)&&(!query.locality||row.entry.localityKey===query.locality))
      .map(row=>row.entry));
  }

  function mapStreet(label,district) {
    const query=streetParts(label);
    const districtKey=cleanName(fold(district));
    const key=JSON.stringify([query.name,query.kind,districtKey]);
    if(mappedStreets.has(key))return mappedStreets.get(key);
    const exact=candidates(officialNames,query);
    const alternatives=exact.length ? exact : candidates(names,query);
    const scoped=alternatives.filter(entry=>entry.localityKey===districtKey);
    const possible=scoped.length ? scoped : alternatives.filter(entry=>!entry.localityKey.endsWith(' район'));
    let entry=possible.length===1 ? possible[0] : null;
    if(!entry && query.name) {
      // Keep unresolved OSM geography separate from official entries with similar names.
      const id='osm-'+createHash('sha256').update(key).digest('hex').slice(0,16);
      entry=entries.get(id)??{id,name:label,type:query.kind,locality:district,localityKey:districtKey};
      if(!entries.has(id)){
        entries.set(id,entry);
        addLabels(entry,label);
      }
    }
    mappedStreets.set(key,entry);
    return entry;
  }

  for(const [label,house,lat,lng,district,source] of osm.houses){
    const number=houseNumber(house);
    if(!number||!Number.isFinite(lat)||!Number.isFinite(lng)) continue;
    const area=osm.districts[district];
    const entry=mapStreet(label,area);
    if(entry)insert(buildings,entry.id+'\n'+number,{id:source,house,lat,lng,area});
  }
  for(const [label,alias,district] of osm.roadAliases){
    const existing=mapStreet(label,osm.districts[district]);
    if(existing)addLabels(existing,alias);
  }

  function locations(entry,number){
    const rows=buildings.get(entry.id+'\n'+number)??[];
    const footprints=rows.filter(row=>!row.id.startsWith('n'));
    const locations=rows.filter(row=>!row.id.startsWith('n')||!footprints.some(building=>closeToBuilding(row,building)));
    return [...new Map(locations.map(row=>[`${row.lat},${row.lng}`,row])).values()];
  }

  function lookup(input){
    const {city,street,house,selection}=input??{};
    if (![city,street,house].every(value=>typeof value==='string')||street.length>160||house.length>40||city.length>80||
        !cities.has(fold(city))||(selection!==undefined&&(typeof selection!=='string'||selection.length>500))) {
      return {status:400,code:'address_incomplete'};
    }
    const query=streetParts(street);
    const number=houseNumber(house);
    if(!number||!/\p{L}/u.test(query.name))return {status:400,code:'address_incomplete'};
    let matches=candidates(names,query);
    const fuzzy=matches.length===0 && query.name.length>=5;
    if(fuzzy)matches=distinct([...names.keys()].filter(name=>oneEdit(name,query.name)||name.endsWith(' '+query.name))
      .flatMap(name=>candidates(names,{...query,name})));
    if(!matches.length)return {status:404,code:'street_not_found'};
    const streetChoice = entry=>({id:'s:'+entry.id, label:`${entry.name}${entry.locality?' · '+entry.locality:''}`});
    const selected=matches.find(entry=>selection===streetChoice(entry).id||
      (selection?.startsWith('b:'+entry.id+'|')&&locations(entry,number).some(row=>selection==='b:'+entry.id+'|'+row.id)));
    if(selection&&!selected)return {status:400,code:'address_choice_expired'};
    if(!selected&&(matches.length!==1||fuzzy)){
      const withBuilding=matches.filter(entry=>locations(entry,number).length>0);
      return {status:409,code:'choose_street',choices:(withBuilding.length?withBuilding:matches).slice(0,6).map(streetChoice)};
    }
    const entry=selected??matches[0];
    const rows=locations(entry,number);
    if(!rows.length)return {status:404,code:'house_not_mapped'};
    const chosen=rows.find(row=>selection==='b:'+entry.id+'|'+row.id);
    if(!chosen&&rows.length!==1)return {status:409,code:'choose_building',choices:rows.slice(0,6).map(row=>({
      id:'b:'+entry.id+'|'+row.id,label:`${entry.name} ${row.house} · ${row.area}`,lat:row.lat,lng:row.lng,
    }))};
    const row=chosen??rows[0];
    return {status:200,address:{city:registry.city,street:entry.name,house:row.house,lat:row.lat,lng:row.lng}};
  }

  const mappedStreetIds=new Set([...buildings.keys()].map(key=>key.split('\n')[0]));
  return {lookup,stats:{streets:entries.size,municipalStreets:registry.streets.length,mappedAddresses:buildings.size,
    mappedMunicipalStreets:registry.streets.filter(street=>mappedStreetIds.has(street.id)).length}};
}
