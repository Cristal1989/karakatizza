# Address directory for delivery

The Mykolaiv directory belongs to the Karakatizza site adapter. KaraPOS and its order protocol do not depend on this directory. The city and accepted spellings are supplied by `mykolaiv/streets.json`. The search implementation only uses that configuration and the accompanying address source.

## Sources

- The [municipal street register](https://mkrada.gov.ua/content/reestr-toponimiv-mista-mikolaiva.html) provides the official names, historic and documentary variants, locality qualifiers, and references to decisions. The register snapshot states 5 November 2025. It includes updates from the [municipal renaming decision](https://mkrada.gov.ua/documents/46471.html), the [mayoral order](https://mkrada.gov.ua/documents/24061.html), and the regional military administration. Street IDs are reused when a uniquely identified current or previous name matches during rebuild.
- `mykolaiv/osm-addresses.json` contains [OpenStreetMap](https://www.openstreetmap.org/copyright) address objects and street name tags under [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Its dataset timestamp and district labels are in the file. The site provides a copy at `/api/delivery/address-data`.
- The state address register is maintained independently. Municipal publications attest to its verification. The city’s public data catalogue did not provide a complete reproducible export of verified address points when these files were updated.

Search uses local data. Exact building points and a selected address are required before the existing route API is called. Distinct mapped buildings and competing street names require selection. Unknown numbers retain manual checkout. A point identifies the mapped building or address node. It does not identify a specific entrance where that data is absent.

## Refreshing the snapshot

Save the current register HTML and an OpenStreetMap extract to temporary files. For a bounded Overpass export, use the following query with the same four district boundaries. Keep the district geometry and the exact house and street tags. The public Nominatim endpoint is not used to build or serve this directory.

```text
[out:json][timeout:80];
rel["boundary"="administrative"]["name"~"^(Миколаїв|Миколаївська міська територіальна громада|Заводський район|Інгульський район|Корабельний район|Центральний район)$"](46.77,31.76,47.15,32.25);
out geom;
(
node["addr:housenumber"]["addr:street"](46.77,31.76,47.15,32.25);
way["building"]["addr:housenumber"]["addr:street"](46.77,31.76,47.15,32.25);
relation["building"]["addr:housenumber"]["addr:street"](46.77,31.76,47.15,32.25);
way["highway"]["name"](46.77,31.76,47.15,32.25);
);
out tags center;
```

Run the generator with Python 3.11 or later. The existing `streets.json` is used to preserve matching IDs.

```sh
python server/data/delivery/build-mykolaiv.py register.html osm-address-extract.json server/data/delivery/mykolaiv
```

Verify the source dates, street and house counts, known renamings, accepted historic names, and the independent test set before committing a refresh. Update `registryUpdated` in the generator when the municipal page states a newer publication date.
