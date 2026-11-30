import { Err, Ok, type Result } from "shulk"

// What a filter on a column compares to: the type the values are cast to
type ColumnKind = "text" | "integer"

export type RecordTable = Readonly<{
  // Columns the spatial filters look at; a centroid is left out where a shape holds it
  geometry: readonly string[]
  filters: Readonly<Record<string, ColumnKind>>
  // Order of the pages; the physical address of a row breaks ties
  order: readonly string[]
  // A column that must be filtered on, the table being too large otherwise
  required?: string
  // The column `from` and `to` apply to
  timeAxis?: string
}>

export type RecordsError = Readonly<{
  status: 400 | 401 | 403 | 404 | 500 | 504
  message: string
}>

export type Envelope = readonly [number, number, number, number]

export type RecordsQuery = Readonly<{
  table: string
  definition: RecordTable
  bbox?: Envelope
  // Well-known text, in WGS 84
  intersects?: string
  // Metres around `intersects`
  buffer?: number
  equalities: readonly Readonly<{ column: string; kind: ColumnKind; values: string[] }>[]
  from?: string
  to?: Readonly<{ value: string; inclusive: boolean }>
  limit: number
  offset: number
}>

export type Column = Readonly<{ name: string; type: string }>

export type Statement = Readonly<{ text: string; values: unknown[] }>

export const DEFAULT_LIMIT = 1000
export const MAXIMUM_LIMIT = 10000
// Beyond this distance a buffer reads whole regions of the largest tables
export const MAXIMUM_BUFFER_IN_METRES = 100000
// A geometry given to `intersects` is kept under this size
export const MAXIMUM_GEOMETRY_LENGTH = 1000000

// The tables Ekylibre reads instead of loading them, with the columns it may filter on
export const RECORD_TABLES: Readonly<Record<string, RecordTable>> = {
  registered_cadastral_parcels: {
    geometry: ["shape"],
    filters: {
      id: "text",
      town_insee_code: "text",
      section_prefix: "text",
      section: "text",
      work_number: "text",
    },
    order: ["id"],
  },
  registered_cadastral_buildings: {
    geometry: ["shape"],
    filters: { id: "integer", reference_name: "text", nature: "text" },
    order: ["id"],
  },
  registered_hydrographic_items: {
    geometry: ["shape", "lines", "point"],
    filters: { id: "text", nature: "text" },
    order: ["id"],
  },
  registered_area_items: {
    geometry: ["shape", "lines", "point"],
    filters: { id: "text", nature: "text", kind: "text" },
    order: ["id"],
  },
  registered_weather_stations: {
    geometry: ["centroid"],
    filters: {
      reference_name: "text",
      country: "text",
      country_zone: "text",
      station_code: "text",
    },
    order: ["reference_name"],
  },
  registered_hourly_weathers: {
    geometry: [],
    filters: { station_id: "text" },
    order: ["station_id", "started_at"],
    required: "station_id",
    timeAxis: "started_at",
  },
  registered_postal_codes: {
    geometry: ["city_shape", "city_centroid"],
    filters: {
      id: "text",
      code: "text",
      postal_code: "text",
      country: "text",
      city_name: "text",
    },
    order: ["id"],
  },
  registered_soil_depths: {
    geometry: ["shape"],
    filters: { id: "text" },
    order: ["id"],
  },
  registered_soil_available_water_capacities: {
    geometry: ["shape"],
    filters: { id: "text" },
    order: ["id"],
  },
  registered_natural_zones: {
    geometry: ["shape"],
    filters: { id: "text", nature: "text" },
    order: ["id"],
  },
  registered_protected_water_zones: {
    geometry: ["shape"],
    filters: { id: "text" },
    order: ["id"],
  },
  registered_quality_and_origin_signs: {
    geometry: [],
    filters: { id: "integer", ida: "integer" },
    order: ["id"],
  },
  registered_graphic_parcels: {
    geometry: ["shape"],
    filters: { id: "text", city_name: "text", cap_crop_code: "text" },
    order: ["id"],
  },
  registered_cadastral_prices: {
    geometry: ["centroid"],
    filters: {
      id: "integer",
      cadastral_parcel_id: "text",
      mutation_id: "text",
      postal_code: "text",
      department: "text",
    },
    order: ["id"],
  },
}

const PAGING = ["limit", "offset"]
const SPATIAL = ["bbox", "intersects", "buffer"]
const TEMPORAL = ["from", "to"]

const INTEGER = /^-?\d{1,10}$/
const NATURAL = /^\d{1,9}$/
const NUMBER = /^-?\d+(\.\d+)?$/
const SRID_PREFIX = /^SRID=(\d+);/i
const WKT =
  /^(POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON|GEOMETRYCOLLECTION)\b[A-Z0-9\s.,()+-]*$/i
const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/

const ONE_DAY_IN_MS = 86400000

const invalid = (message: string): RecordsError => ({ status: 400, message })

const single = (name: string, values: readonly string[]): Result<RecordsError, string> =>
  values.length === 1
    ? Ok(values[0])
    : Err(invalid(`'${name}' is given ${values.length} times, once is expected`))

export function envelopeOf(value: string): Result<RecordsError, Envelope> {
  const parts = value.split(",").map((part) => part.trim())
  const numbers = parts.map(Number)
  const [minLon, minLat, maxLon, maxLat] = numbers

  if (parts.length !== 4 || !parts.every((part) => NUMBER.test(part))) {
    return Err(invalid("'bbox' is minLon,minLat,maxLon,maxLat in degrees (WGS 84)"))
  }
  if (minLon < -180 || maxLon > 180 || minLat < -90 || maxLat > 90) {
    return Err(invalid("'bbox' lies outside longitudes -180..180 and latitudes -90..90"))
  }
  if (minLon > maxLon || minLat > maxLat) {
    return Err(invalid("'bbox' gives its minimum after its maximum"))
  }

  return Ok([minLon, minLat, maxLon, maxLat])
}

/**
 * The well-known text of a geometry given as WKT or EWKT, which must be in WGS 84.
 */
export function wellKnownTextOf(value: string): Result<RecordsError, string> {
  const trimmed = value.trim()
  const srid = SRID_PREFIX.exec(trimmed)
  const text = trimmed.replace(SRID_PREFIX, "").trim()

  if (trimmed.length > MAXIMUM_GEOMETRY_LENGTH) {
    return Err(
      invalid(`'intersects' is longer than ${MAXIMUM_GEOMETRY_LENGTH} characters`),
    )
  }
  if (srid !== null && srid[1] !== "4326") {
    return Err(invalid(`'intersects' is in SRID ${srid[1]}, only 4326 is accepted`))
  }
  if (!WKT.test(text)) {
    return Err(invalid("'intersects' is not a geometry in WKT or EWKT"))
  }

  return Ok(text)
}

export function bufferOf(value: string): Result<RecordsError, number> {
  const metres = Number(value)

  return NUMBER.test(value.trim()) && metres >= 0 && metres <= MAXIMUM_BUFFER_IN_METRES
    ? Ok(metres)
    : Err(
        invalid(
          `'buffer' is a distance in metres, from 0 to ${MAXIMUM_BUFFER_IN_METRES}`,
        ),
      )
}

const naiveOf = (date: Date) => date.toISOString().slice(0, 19)

/**
 * A moment of ISO 8601 as the timestamps of the database hold it, without time
 * zone: an offset, when given, is brought back to UTC.
 */
export function timestampOf(
  name: string,
  value: string,
): Result<RecordsError, { value: string; dateOnly: boolean }> {
  const parts = TIMESTAMP.exec(value.trim())
  const [, day, time, zone] = parts ?? []
  const local = `${day}T${(time ?? "00:00:00").padEnd(8, ":00").slice(0, 8)}`
  const date = new Date(
    local +
      (zone === undefined || zone === "Z"
        ? "Z"
        : zone.replace(/(\d{2})(\d{2})$/, "$1:$2")),
  )

  if (
    parts === null ||
    isNaN(date.getTime()) ||
    naiveOf(new Date(local + "Z")) !== local
  ) {
    return Err(
      invalid(
        `'${name}' is a date or a moment of ISO 8601, such as 2025-06-01T12:00:00Z`,
      ),
    )
  }

  return Ok({ value: naiveOf(date), dateOnly: time === undefined })
}

function pagingOf(
  parameters: Readonly<Record<string, readonly string[]>>,
  maximumLimit: number,
): Result<RecordsError, { limit: number; offset: number }> {
  const limitValues = parameters.limit ?? [String(Math.min(DEFAULT_LIMIT, maximumLimit))]
  const offsetValues = parameters.offset ?? ["0"]

  return single("limit", limitValues).flatMap((limit) =>
    single("offset", offsetValues).flatMap((offset) =>
      NATURAL.test(limit) && Number(limit) >= 1
        ? NATURAL.test(offset)
          ? Ok({ limit: Math.min(Number(limit), maximumLimit), offset: Number(offset) })
          : Err(invalid("'offset' is a whole number from 0"))
        : Err(invalid(`'limit' is a whole number from 1 to ${maximumLimit}`)),
    ),
  )
}

const optional = <T>(
  values: readonly string[] | undefined,
  name: string,
  parse: (value: string) => Result<RecordsError, T>,
): Result<RecordsError, T | undefined> =>
  values === undefined ? Ok(undefined) : single(name, values).flatMap(parse)

/**
 * What a request asks of a table, checked against what the table can answer.
 *
 * @param parameters every parameter of the request with all its values
 * @param maximumLimit the largest page the plan of the caller gives
 */
export function recordsQueryOf(
  table: string,
  parameters: Readonly<Record<string, readonly string[]>>,
  maximumLimit: number,
): Result<RecordsError, RecordsQuery> {
  const definition = RECORD_TABLES[table]

  if (definition === undefined) {
    return Err({ status: 404, message: `No records are served for '${table}'` })
  }

  const names = Object.keys(parameters)
  const allowed = [
    ...PAGING,
    ...(definition.geometry.length > 0 ? SPATIAL : []),
    ...(definition.timeAxis !== undefined ? TEMPORAL : []),
    ...Object.keys(definition.filters),
  ]
  const unknown = names.filter((name) => !allowed.includes(name))
  const filters = names.filter((name) => !PAGING.includes(name))

  if (unknown.length > 0) {
    return Err(
      invalid(
        `Unknown filter ${unknown.map((name) => `'${name}'`).join(", ")} on ${table}: allowed are ${allowed.join(", ")}`,
      ),
    )
  }
  if (filters.length === 0) {
    return Err(
      invalid(
        `At least one filter is needed on ${table}: ${allowed.slice(2).join(", ")}`,
      ),
    )
  }
  if (
    definition.required !== undefined &&
    parameters[definition.required] === undefined
  ) {
    return Err(invalid(`'${definition.required}' is required on ${table}`))
  }
  if (parameters.buffer !== undefined && parameters.intersects === undefined) {
    return Err(invalid("'buffer' goes with 'intersects'"))
  }

  const equalities = Object.entries(definition.filters)
    .filter(([column]) => parameters[column] !== undefined)
    .map(([column, kind]) => ({ column, kind, values: [...parameters[column]] }))
  const wrongInteger = equalities.find(
    (equality) =>
      equality.kind === "integer" &&
      !equality.values.every((value) => INTEGER.test(value)),
  )
  const empty = equalities.find((equality) => equality.values.length === 0)

  if (wrongInteger !== undefined) {
    return Err(invalid(`'${wrongInteger.column}' is a whole number`))
  }
  if (empty !== undefined) {
    return Err(invalid(`'${empty.column}' is given no value`))
  }

  return optional(parameters.bbox, "bbox", envelopeOf).flatMap((bbox) =>
    optional(parameters.intersects, "intersects", wellKnownTextOf).flatMap((intersects) =>
      optional(parameters.buffer, "buffer", bufferOf).flatMap((buffer) =>
        optional(parameters.from, "from", (value) => timestampOf("from", value)).flatMap(
          (from) =>
            optional(parameters.to, "to", (value) => timestampOf("to", value)).flatMap(
              (to) =>
                pagingOf(parameters, maximumLimit).map((paging): RecordsQuery => ({
                  table,
                  definition,
                  bbox,
                  intersects,
                  buffer,
                  equalities,
                  from: from?.value,
                  // A day given alone to `to` is taken whole
                  to:
                    to === undefined
                      ? undefined
                      : to.dateOnly
                        ? {
                            value: naiveOf(
                              new Date(
                                new Date(to.value + "Z").getTime() + ONE_DAY_IN_MS,
                              ),
                            ),
                            inclusive: false,
                          }
                        : { value: to.value, inclusive: true },
                  ...paging,
                })),
            ),
        ),
      ),
    ),
  )
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`

/**
 * How a column is written in the answer: geometries in EWKT, moments in ISO
 * 8601, decimals as numbers, intervals as ISO 8601 durations.
 */
export function projectionOf(column: Column): string {
  const name = `r.${quoted(column.name)}`
  const as = ` AS ${quoted(column.name)}`
  const projections: Record<string, string> = {
    geometry: `postgis.ST_AsEWKT(${name})`,
    geography: `postgis.ST_AsEWKT(${name})`,
    date: `to_char(${name}, 'YYYY-MM-DD')`,
    timestamp: `to_char(${name}, 'YYYY-MM-DD"T"HH24:MI:SS')`,
    timestamptz: `to_char(${name} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
    interval: `${name}::text`,
    numeric: `${name}::float8`,
  }

  return (projections[column.type] ?? name) + as
}

/**
 * The query reading one page of records, and whether more come after it: one
 * row more than the page is asked for.
 */
export function statementOf(
  query: RecordsQuery,
  columns: readonly Column[],
  schema: string,
): Statement {
  const values: unknown[] = []
  const parameter = (value: unknown) => {
    values.push(value)
    return `$${values.length}`
  }
  const geometry = query.definition.geometry.map((column) => `r.${quoted(column)}`)
  const anyOf = (condition: (column: string) => string) =>
    `(${geometry.map(condition).join(" OR ")})`

  const envelope =
    query.bbox === undefined
      ? undefined
      : `postgis.ST_MakeEnvelope(${query.bbox.map((value) => `${parameter(value)}::float8`).join(", ")}, 4326)`
  const shape =
    query.intersects === undefined
      ? undefined
      : `postgis.ST_GeomFromText(${parameter(query.intersects)}, 4326)`
  const buffer =
    query.buffer === undefined ? undefined : `${parameter(query.buffer)}::float8`
  // A degree of latitude is never shorter than 110 km, nor one of longitude than
  // that times the cosine of the latitude: the box is wide enough for the index
  const bufferInDegrees = `${buffer} / (110000 * cos(radians(least(85, greatest(abs(postgis.ST_YMin(${shape})), abs(postgis.ST_YMax(${shape})))))))`

  const conditions = [
    envelope === undefined ? undefined : anyOf((column) => `${column} && ${envelope}`),
    shape === undefined
      ? undefined
      : buffer === undefined
        ? anyOf((column) => `postgis.ST_Intersects(${column}, ${shape})`)
        : anyOf(
            (column) =>
              `(${column} && postgis.ST_Expand(${shape}, ${bufferInDegrees}) AND postgis.ST_DWithin(${column}::postgis.geography, ${shape}::postgis.geography, ${buffer}))`,
          ),
    ...query.equalities.map(
      (equality) =>
        `r.${quoted(equality.column)} = ANY(${parameter(equality.values)}::${equality.kind}[])`,
    ),
    query.from === undefined
      ? undefined
      : `r.${quoted(query.definition.timeAxis ?? "")} >= ${parameter(query.from)}::timestamp`,
    query.to === undefined
      ? undefined
      : `r.${quoted(query.definition.timeAxis ?? "")} ${query.to.inclusive ? "<=" : "<"} ${parameter(query.to.value)}::timestamp`,
  ].filter((condition) => condition !== undefined)

  const table = `${quoted(schema)}.${quoted(query.table)} r`
  const order = query.definition.order.map(quoted)
  const limit = parameter(query.limit + 1)
  const offset = parameter(query.offset)
  const isSpatial = envelope !== undefined || shape !== undefined

  // With a place, the rows of that place are gathered first then sorted: asked
  // for the order of the key, the planner would walk the whole table by its key
  const page = isSpatial
    ? `matched AS MATERIALIZED (
         SELECT r.ctid AS record_ctid, ${order.map((column) => `r.${column}`).join(", ")}
           FROM ${table} WHERE ${conditions.join(" AND ")}),
       page AS (
         SELECT record_ctid FROM matched
          ORDER BY ${order.join(", ")}, record_ctid LIMIT ${limit} OFFSET ${offset})`
    : `page AS (
         SELECT r.ctid AS record_ctid FROM ${table} WHERE ${conditions.join(" AND ")}
          ORDER BY ${order.map((column) => `r.${column}`).join(", ")}, r.ctid
          LIMIT ${limit} OFFSET ${offset})`

  const text = `WITH ${page}
    SELECT ${columns.map(projectionOf).join(", ")}
      FROM ${table}
     WHERE r.ctid = ANY(ARRAY(SELECT record_ctid FROM page))
     ORDER BY ${order.map((column) => `r.${column}`).join(", ")}, r.ctid;`

  return { text, values }
}

/**
 * The parameters of a request body: a JSON object whose values are texts,
 * numbers or lists of them.
 */
export function parametersOfBody(
  body: unknown,
): Result<RecordsError, Record<string, string[]>> {
  const isScalar = (value: unknown) =>
    typeof value === "string" || typeof value === "number"

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return Err(invalid("The body is a JSON object of filters"))
  }

  const entries = Object.entries(body)
  const wrong = entries.find(
    ([, value]) => !isScalar(value) && !(Array.isArray(value) && value.every(isScalar)),
  )

  return wrong !== undefined
    ? Err(invalid(`'${wrong[0]}' is a text, a number or a list of them`))
    : Ok(
        Object.fromEntries(
          entries.map(([name, value]) => [
            name,
            (Array.isArray(value) ? value : [value]).map(String),
          ]),
        ),
      )
}

/**
 * The parameters of a query string, each with all its values.
 */
export function parametersOfSearch(search: URLSearchParams): Record<string, string[]> {
  return Object.fromEntries(
    [...new Set(search.keys())].map((name) => [name, search.getAll(name)]),
  )
}

/**
 * What the database said, as an answer to the caller.
 */
export function errorOfDatabase(error: {
  code?: string
  message?: string
  hint?: string
}): RecordsError {
  const message = error.message ?? ""
  // PostGIS tells where it stopped reading a geometry in the hint
  const said = `${message} ${error.hint ?? ""}`

  if (error.code === "57014") {
    return {
      status: 504,
      message: "The query took too long: narrow the area or add filters",
    }
  }
  if (/parse error|invalid geometry|unknown wkb|invalid input syntax/i.test(said)) {
    return invalid(`The database refused the filters: ${message}`)
  }

  return { status: 500, message: "The records could not be read" }
}
