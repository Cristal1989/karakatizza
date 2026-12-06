"""Build the Mykolaiv address files from a municipal HTML export and a bounded OSM export."""

import argparse
from collections import defaultdict
from hashlib import sha256
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import unicodedata


REGISTRY = 'https://mkrada.gov.ua/content/reestr-toponimiv-mista-mikolaiva.html'
RENAME_ACTS = [
    'https://mkrada.gov.ua/documents/46471.html',
    'https://mkrada.gov.ua/documents/24061.html',
    'https://mkrada.gov.ua/news/22365.html',
    'https://dostup.org.ua/request/132123/response/413244/attach/4/..273%2026.07.2024.pdf',
]
TYPES = {
    'вулиця': 'street', 'вул': 'street', 'ул': 'street', 'улица': 'street',
    'провулок': 'lane', 'пров': 'lane', 'переулок': 'lane', 'переул': 'lane', 'пер': 'lane',
    'проспект': 'avenue', 'просп': 'avenue', 'пр': 'avenue', 'пр-т': 'avenue',
    'площа': 'square', 'пл': 'square', 'площадь': 'square',
    'бульвар': 'boulevard', 'бульв': 'boulevard', 'бул': 'boulevard',
    'проїзд': 'drive', 'проезд': 'drive', 'пр-д': 'drive', 'шосе': 'highway', 'шоссе': 'highway',
    'узвіз': 'descent', 'спуск': 'descent', 'набережна': 'embankment', 'набережная': 'embankment',
    'тупик': 'dead-end', 'в’їзд': 'entry', "в'їзд": 'entry', 'виїзд': 'exit', 'виїзди': 'exit',
    'кілометр': 'kilometre', 'км': 'kilometre',
}


def plain(text):
    text = unicodedata.normalize('NFKC', text)
    return re.sub(r'\s+', ' ', text).strip()


def words(text):
    return plain(text).casefold().split(' ')


def street_type(text):
    parts = words(text)
    return TYPES.get(parts[-1].strip('.')) or TYPES.get(parts[0].strip('.'))


class Rows(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.rows = []
        self.row = None
        self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag == 'tr':
            self.row = []
        elif tag in ('td', 'th') and self.row is not None:
            self.cell = []
        elif tag == 'br' and self.cell is not None:
            self.cell.append('\n')

    def handle_endtag(self, tag):
        if self.cell is not None and tag in ('p', 'div'):
            self.cell.append('\n')
        elif self.row is not None and self.cell is not None and tag in ('td', 'th'):
            self.row.append(''.join(self.cell))
            self.cell = None
        elif tag == 'tr' and self.row is not None:
            self.rows.append(self.row)
            self.row = None

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)


def aliases(raw):
    # Break at record separators after stripping editorial notes, including multi-line notes.
    raw = re.sub(r'\([^)]*\)', '', raw)
    result = {}
    for match in re.finditer(r'(\*{0,2})([^*\n]+)', raw):
        marker, value = match.groups()
        value = plain(value).strip(' ;,–—')
        if not value or len(value) > 120 or not re.search('[А-Яа-яІіЇїЄєҐґ]', value):
            continue
        if not street_type(value) and (not marker or len(value.split()) > 4):
            continue
        if re.search(r'\b(?:рішення|розпорядження|історична|перейменувал|помилково)\w*\b', value, re.I):
            continue
        key = value.casefold()
        if key not in result:
            result[key] = [value, 'document' if marker else 'historical']
    return list(result.values())


def registry(path, previous):
    parser = Rows()
    parser.feed(path.read_text(encoding='utf-8-sig'))
    prior = defaultdict(set)
    for old in previous:
        for name in [old['name'], *(a[0] for a in old['aliases'])]:
            prior[(name.casefold(), old['type'], old['locality'].casefold())].add(old['id'])
    current = {}
    for row in parser.rows:
        if len(row) != 6 or not plain(row[0]).isdigit():
            continue
        raw_name = plain(row[1])
        name = re.sub(r'\s*\([^)]*\)', '', raw_name).strip()
        kind = street_type(name)
        if not kind:
            continue
        qualified = re.search(r'\(([^)]+)\)', raw_name)
        district = re.search(r'\(\s*((?:Центральний|Заводський|Інгульський|Корабельний) район)\s*\)', row[4], re.I)
        locality = plain(qualified[1]) if qualified else (plain(district[1]) if district else '')
        key = (name.casefold(), kind, locality.casefold())
        known = prior[key]
        identifier = next(iter(known)) if len(known) == 1 else 'mk-' + sha256('\n'.join(key).encode()).hexdigest()[:16]
        entry = current.setdefault(key, {'id': identifier, 'name': name, 'type': kind, 'locality': locality,
                                        'aliases': [], 'registryRow': int(plain(row[0])), 'acts': plain(row[5])})
        entry['aliases'].extend(a for a in aliases(row[4]) if a[0].casefold() != name.casefold() and a not in entry['aliases'])
    entries = list(current.values())
    if len(entries) < 1000 or len({x['id'] for x in entries}) != len(entries):
        raise ValueError('Incomplete register or conflicting stable street IDs')
    return entries


def rings(members):
    edges = [[(point['lon'], point['lat']) for point in member['geometry']]
             for member in members if member.get('role') == 'outer' and 'geometry' in member]
    rings = []
    while edges:
        chain = edges.pop()
        while chain[-1] != chain[0]:
            end = chain[-1]
            match = next((i for i, edge in enumerate(edges) if end in (edge[0], edge[-1])), None)
            if match is None:
                raise ValueError('An OSM district boundary is open')
            edge = edges.pop(match)
            if edge[-1] == end:
                edge.reverse()
            chain.extend(edge[1:])
        rings.append(chain)
    return rings


def contains(point, ring):
    x, y = point
    inside = False
    for (a, b), (c, d) in zip(ring, ring[1:]):
        if (b > y) != (d > y) and x < (c - a) * (y - b) / (d - b) + a:
            inside = not inside
    return inside


def osm_data(path):
    data = json.loads(path.read_text(encoding='utf-8-sig'))
    if data.get('remark'):
        raise ValueError('Incomplete OSM export')
    district_polygons = []
    for obj in data['elements']:
        if 'members' not in obj:
            continue
        for polygon in rings(obj['members']):
            xs, ys = zip(*polygon)
            district_polygons.append((obj['tags']['name'], polygon, (min(xs), min(ys), max(xs), max(ys))))
    districts = sorted({name for name, _, _ in district_polygons})
    if len(districts) != 4:
        raise ValueError('All four Mykolaiv districts are needed')

    houses = []
    roads = set()
    for obj in data['elements']:
        tags = obj.get('tags', {})
        point = obj.get('center', obj)
        x, y = point.get('lon'), point.get('lat')
        if x is None or y is None or 'members' in obj:
            continue
        matches = {name for name, ring, (left, bottom, right, top) in district_polygons
                   if left <= x <= right and bottom <= y <= top and contains((x, y), ring)}
        if len(matches) != 1:
            continue
        district = districts.index(next(iter(matches)))
        if tags.get('highway') and tags.get('name'):
            for field in ('name:uk', 'name:ru', 'old_name', 'old_name:ru', 'old_name:uk', 'alt_name', 'short_name'):
                for alternative in tags.get(field, '').split(';'):
                    if plain(alternative) and plain(alternative) != plain(tags['name']):
                        roads.add((plain(tags['name']), plain(alternative), district, field))
        if 'addr:street' not in tags or 'addr:housenumber' not in tags:
            continue
        is_building = obj['type'] in ('way', 'relation') and tags.get('building') not in (None, 'no')
        is_address_node = obj['type'] == 'node' and not {'shop', 'amenity', 'office', 'craft', 'tourism', 'leisure',
                                                        'healthcare', 'historic', 'name', 'addr:interpolation'}.intersection(tags)
        if not (is_building or is_address_node):
            continue
        city = plain(tags.get('addr:city', '')).casefold()
        if city and city not in ('миколаїв', 'николаев', 'mykolaiv'):
            continue
        houses.append([plain(tags['addr:street']), plain(tags['addr:housenumber']), round(y, 7), round(x, 7),
                       district, obj['type'][0] + str(obj['id'])])
    if len(houses) < 20000:
        raise ValueError('Incomplete Mykolaiv address coverage')
    return {'timestamp': data['osm3s']['timestamp_osm_base'], 'districts': districts,
            'houses': sorted(houses), 'roadAliases': sorted(roads)}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('registry', type=Path)
    cli.add_argument('osm', type=Path)
    cli.add_argument('output', type=Path)
    args = cli.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    street_file = args.output / 'streets.json'
    previous = json.loads(street_file.read_text(encoding='utf-8'))['streets'] if street_file.exists() else []
    streets = registry(args.registry, previous)
    osm = osm_data(args.osm)
    write_data(street_file, {'city': 'Миколаїв', 'cityAliases': ['Николаев', 'Mykolaiv'],
                            'registryUpdated': '2025-11-05', 'registry': REGISTRY,
                            'renameActs': RENAME_ACTS, 'streets': streets}, {'streets'})
    write_data(args.output / 'osm-addresses.json', {
        'source': 'https://www.openstreetmap.org/copyright', 'license': 'ODbL-1.0', **osm,
    }, {'houses', 'roadAliases'})
    print(f'{len(streets)} registry streets; {sum(len(x["aliases"]) for x in streets)} registry aliases; '
          f'{len(osm["houses"])} OSM address objects; {len(osm["roadAliases"])} OSM name references')


def write_data(path, data, multiline):
    def encode(value):
        return json.dumps(value, ensure_ascii=False, separators=(',', ':'))

    members = []
    for key, value in data.items():
        rendered = '[\n    ' + ',\n    '.join(map(encode, value)) + '\n  ]' if key in multiline else encode(value)
        members.append(f'  {encode(key)}: {rendered}')
    path.write_text('{\n' + ',\n'.join(members) + '\n}\n', encoding='utf-8', newline='\n')


if __name__ == '__main__':
    main()
