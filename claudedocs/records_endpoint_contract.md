# `/records/:table` — raw records for Ekylibre (proposal)

Ekylibre 5.0-final no longer loads the heavy geographic datasets of Lexicon (cadastre,
hydrography, weather, postal codes, soil, protected zones, quality signs…) in each instance. It
asks the API for the few records a page needs. The existing JSON of the site is a presentation
format (translated labels, formatted values, 150 rows a page); Ekylibre needs the rows as stored,
with their original column names and geometries, filtered in space.

## Request

`GET /records/<table>.json?<filters>` or `POST /records/<table>.json` with the same filters as a
JSON object (needed when `intersects` carries a long geometry). `<table>` is one of the allowed
tables below (others: 404).

| Filter | Meaning |
| --- | --- |
| `bbox=minLon,minLat,maxLon,maxLat` | rows whose geometry (any of the table's geometry columns) overlaps the envelope (`&&` + `ST_MakeEnvelope(…, 4326)`) |
| `intersects=<EWKT or WKT, SRID 4326>` | rows whose geometry intersects it (`ST_Intersects`, any geometry column) |
| `buffer=<meters>` | with `intersects`: rows within that distance (`ST_DWithin(col::geography, g::geography, buffer)`) |
| `<column>=<value>` | equality on an allowed filter column; repeat the parameter (or give a JSON array) for `IN` |
| `from`, `to` (ISO 8601) | on `started_at` (tables with a time axis only), inclusive |
| `limit` (default 1000, max 10000), `offset` | paging, stable order by primary key (or `started_at` for hourly weathers) |

At least one filter is required (no full table dump). Bad values: 400 with a message.

## Response

```json
{ "table": "registered_cadastral_parcels", "count": 12, "next_offset": null,
  "records": [ { "id": "17306000AB0012", "section": "AB", "work_number": "12", "net_surface_area": 1520,
                 "shape": "SRID=4326;MULTIPOLYGON(((...)))", "centroid": "SRID=4326;POINT(-0.78 45.81)" } ] }
```

Every column of the table, under its database name; geometries as EWKT (`ST_AsEWKT`), dates and
timestamps ISO 8601, jsonb as JSON, arrays as JSON arrays, intervals as ISO 8601 durations or
Postgres text. `next_offset` is set when more rows match.

## Tables and filter columns

| Table | Geometry columns | Filter columns |
| --- | --- | --- |
| registered_cadastral_parcels | shape, centroid | id, section, work_number, town_insee_code |
| registered_cadastral_buildings | shape, centroid | id, nature |
| registered_hydrographic_items | shape, lines, point | id, nature |
| registered_area_items | shape, lines, point | id, nature |
| registered_weather_stations | centroid | reference_name, country, country_zone |
| registered_hourly_weathers | — | station_id (required), from/to on started_at |
| registered_postal_codes | city_shape, city_centroid | id, code, postal_code, country |
| registered_soil_depths | shape, centroid | id |
| registered_soil_available_water_capacities | shape, centroid | id |
| registered_natural_zones | shape, centroid | id, nature |
| registered_protected_water_zones | shape, centroid | id |
| registered_quality_and_origin_signs | — | id, ida |
| registered_graphic_parcels | shape, centroid | id |
| registered_cadastral_prices | — (centroid if present) | id, cadastral_parcel_id, postal_code |

Adjust the filter columns to the real ones of the serving schema (check `\d lexicon.<table>`); drop
a column that does not exist and say so.

## Access

Same rules as the rest of the API: anonymous callers are limited per address, a key gets the limits
of its plan. A table whose datasource is reserved (`scope :members`) requires a key with that scope.
Responses carry `RateLimit-*` headers and `Cache-Control: public, max-age=3600` (reference data).
