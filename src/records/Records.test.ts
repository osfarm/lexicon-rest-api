import { describe, expect, test } from "bun:test"
import {
  bufferOf,
  envelopeOf,
  errorOfDatabase,
  parametersOfBody,
  parametersOfSearch,
  projectionOf,
  recordsQueryOf,
  statementOf,
  timestampOf,
  wellKnownTextOf,
} from "./Records"

const asked = (table: string, parameters: Record<string, string[]>, maximum = 10000) =>
  recordsQueryOf(table, parameters, maximum)

const statusOf = (table: string, parameters: Record<string, string[]>) => {
  const result = asked(table, parameters)

  return result._state === "Err" ? result.val.status : 200
}

describe("recordsQueryOf", () => {
  test("refuses a table that is not served", () => {
    expect(statusOf("registered_cadastral_owners", { id: ["1"] })).toBe(404)
    expect(statusOf("pg_user", { id: ["1"] })).toBe(404)
  })

  test("asks for one filter at least, paging is none", () => {
    expect(statusOf("registered_postal_codes", {})).toBe(400)
    expect(statusOf("registered_postal_codes", { limit: ["10"] })).toBe(400)
    expect(statusOf("registered_postal_codes", { postal_code: ["17250"] })).toBe(200)
  })

  test("refuses a column that cannot be filtered on", () => {
    expect(statusOf("registered_cadastral_parcels", { shape: ["x"] })).toBe(400)
    expect(statusOf("registered_cadastral_parcels", { "id; DROP": ["x"] })).toBe(400)
  })

  test("refuses a place on a table without geometry, a period on one without time", () => {
    expect(statusOf("registered_quality_and_origin_signs", { bbox: ["0,0,1,1"] })).toBe(
      400,
    )
    expect(statusOf("registered_postal_codes", { from: ["2025-01-01"], id: ["x"] })).toBe(
      400,
    )
  })

  test("needs the station of hourly weathers", () => {
    expect(statusOf("registered_hourly_weathers", { from: ["2025-01-01"] })).toBe(400)
    expect(statusOf("registered_hourly_weathers", { station_id: ["FR17300009"] })).toBe(
      200,
    )
  })

  test("a buffer goes with a geometry", () => {
    expect(statusOf("registered_weather_stations", { buffer: ["100"] })).toBe(400)
    expect(
      statusOf("registered_weather_stations", {
        intersects: ["POINT(-0.78 45.81)"],
        buffer: ["30000"],
      }),
    ).toBe(200)
  })

  test("checks whole numbers", () => {
    expect(statusOf("registered_quality_and_origin_signs", { ida: ["12", "x"] })).toBe(
      400,
    )
    expect(statusOf("registered_quality_and_origin_signs", { ida: ["12", "13"] })).toBe(
      200,
    )
  })

  test("keeps every value of a filter", () => {
    const result = asked("registered_postal_codes", { postal_code: ["17250", "17300"] })

    expect(result._state === "Ok" && result.val.equalities).toEqual([
      { column: "postal_code", kind: "text", values: ["17250", "17300"] },
    ])
  })

  test("pages within the plan", () => {
    const pagingOf = (parameters: Record<string, string[]>, maximum: number) => {
      const result = asked(
        "registered_soil_depths",
        { id: ["1"], ...parameters },
        maximum,
      )

      return result._state === "Ok"
        ? [result.val.limit, result.val.offset]
        : result.val.status
    }

    expect(pagingOf({}, 10000)).toEqual([1000, 0])
    expect(pagingOf({}, 150)).toEqual([150, 0])
    expect(pagingOf({ limit: ["5000"], offset: ["20"] }, 1000)).toEqual([1000, 20])
    expect(pagingOf({ limit: ["0"] }, 1000)).toBe(400)
    expect(pagingOf({ limit: ["-1"] }, 1000)).toBe(400)
    expect(pagingOf({ offset: ["1.5"] }, 1000)).toBe(400)
    expect(pagingOf({ limit: ["10", "20"] }, 1000)).toBe(400)
  })

  test("takes a day given to `to` whole", () => {
    const result = asked("registered_hourly_weathers", {
      station_id: ["FR17300009"],
      from: ["2025-06-01"],
      to: ["2025-06-30"],
    })

    expect(result._state === "Ok" && [result.val.from, result.val.to]).toEqual([
      "2025-06-01T00:00:00",
      { value: "2025-07-01T00:00:00", inclusive: false },
    ])
  })
})

describe("envelopeOf", () => {
  test("reads four degrees", () => {
    expect(envelopeOf("-0.79,45.80,-0.77,45.82").val).toEqual([-0.79, 45.8, -0.77, 45.82])
  })

  test("refuses what is not an envelope", () => {
    expect(envelopeOf("1,2,3")._state).toBe("Err")
    expect(envelopeOf("a,b,c,d")._state).toBe("Err")
    expect(envelopeOf("1,2,0,3")._state).toBe("Err")
    expect(envelopeOf("-200,0,0,1")._state).toBe("Err")
    expect(envelopeOf("1e3,0,2,1")._state).toBe("Err")
  })
})

describe("wellKnownTextOf", () => {
  test("reads WKT and EWKT in WGS 84", () => {
    expect(wellKnownTextOf("POINT(-0.78 45.81)").val).toBe("POINT(-0.78 45.81)")
    expect(wellKnownTextOf("SRID=4326;POLYGON((0 0,1 0,1 1,0 0))").val).toBe(
      "POLYGON((0 0,1 0,1 1,0 0))",
    )
  })

  test("refuses another system and what is not a geometry", () => {
    expect(wellKnownTextOf("SRID=2154;POINT(400000 6500000)")._state).toBe("Err")
    expect(wellKnownTextOf("POINT(0 0)'); DROP TABLE x; --")._state).toBe("Err")
    expect(wellKnownTextOf("CIRCLE(0 0)")._state).toBe("Err")
  })
})

describe("bufferOf", () => {
  test("is a distance in metres, bounded", () => {
    expect(bufferOf("500").val).toBe(500)
    expect(bufferOf("-1")._state).toBe("Err")
    expect(bufferOf("100001")._state).toBe("Err")
    expect(bufferOf("ten")._state).toBe("Err")
  })
})

describe("timestampOf", () => {
  test("reads a day, a moment, a moment with an offset", () => {
    expect(timestampOf("from", "2025-06-01").val).toEqual({
      value: "2025-06-01T00:00:00",
      dateOnly: true,
    })
    expect(timestampOf("from", "2025-06-01T10:30").val).toEqual({
      value: "2025-06-01T10:30:00",
      dateOnly: false,
    })
    expect(timestampOf("from", "2025-06-01T10:30:00+02:00").val).toEqual({
      value: "2025-06-01T08:30:00",
      dateOnly: false,
    })
    expect(timestampOf("from", "2025-06-01T10:30:00Z").val).toEqual({
      value: "2025-06-01T10:30:00",
      dateOnly: false,
    })
  })

  test("refuses what is not a moment", () => {
    expect(timestampOf("from", "2025-02-30")._state).toBe("Err")
    expect(timestampOf("from", "yesterday")._state).toBe("Err")
    expect(timestampOf("from", "2025-06-01T25:00")._state).toBe("Err")
  })
})

describe("parameters", () => {
  test("of a query string keep repeated values", () => {
    expect(parametersOfSearch(new URLSearchParams("id=1&id=2&limit=5"))).toEqual({
      id: ["1", "2"],
      limit: ["5"],
    })
  })

  test("of a body take texts, numbers and lists", () => {
    expect(parametersOfBody({ id: [1, "2"], limit: 5 }).val).toEqual({
      id: ["1", "2"],
      limit: ["5"],
    })
    expect(parametersOfBody([1])._state).toBe("Err")
    expect(parametersOfBody({ id: { a: 1 } })._state).toBe("Err")
    expect(parametersOfBody(null)._state).toBe("Err")
  })
})

describe("projectionOf", () => {
  test("writes geometries in EWKT, moments in ISO 8601, decimals as numbers", () => {
    expect(projectionOf({ name: "shape", type: "geometry" })).toBe(
      'postgis.ST_AsEWKT(r."shape") AS "shape"',
    )
    expect(projectionOf({ name: "started_at", type: "timestamp" })).toContain(
      "HH24:MI:SS",
    )
    expect(projectionOf({ name: "rain", type: "numeric" })).toBe(
      'r."rain"::float8 AS "rain"',
    )
    expect(projectionOf({ name: "id", type: "varchar" })).toBe('r."id" AS "id"')
  })
})

describe("statementOf", () => {
  const columns = [
    { name: "id", type: "varchar" },
    { name: "shape", type: "geometry" },
  ]

  test("passes every value as a parameter", () => {
    const result = asked("registered_cadastral_parcels", {
      bbox: ["-0.79,45.80,-0.77,45.82"],
      section: ["ZO'; --"],
      limit: ["10"],
      offset: ["20"],
    })
    const statement =
      result._state === "Ok" ? statementOf(result.val, columns, "lexicon") : undefined

    expect(statement?.values).toEqual([-0.79, 45.8, -0.77, 45.82, ["ZO'; --"], 11, 20])
    expect(statement?.text).not.toContain("ZO'")
    expect(statement?.text).toContain('"lexicon"."registered_cadastral_parcels" r')
  })

  test("gathers the rows of a place before sorting them, not otherwise", () => {
    const textOf = (parameters: Record<string, string[]>) => {
      const result = asked("registered_cadastral_parcels", parameters)

      return result._state === "Ok"
        ? statementOf(result.val, columns, "lexicon").text
        : ""
    }

    expect(textOf({ bbox: ["0,0,1,1"] })).toContain("MATERIALIZED")
    expect(textOf({ intersects: ["POINT(0 0)"] })).toContain("MATERIALIZED")
    expect(textOf({ town_insee_code: ["17387"] })).not.toContain("MATERIALIZED")
  })

  test("looks at every geometry column of a table", () => {
    const result = asked("registered_area_items", {
      intersects: ["POINT(4.848 47.073)"],
      buffer: ["100"],
    })
    const text =
      result._state === "Ok" ? statementOf(result.val, columns, "lexicon").text : ""

    expect(text).toContain('r."shape"::postgis.geography')
    expect(text).toContain('r."lines"::postgis.geography')
    expect(text).toContain('r."point"::postgis.geography')
    expect(text).toContain("postgis.ST_Expand")
  })
})

describe("errorOfDatabase", () => {
  test("tells a query too long from a geometry refused", () => {
    expect(
      errorOfDatabase({ code: "57014", message: "canceling statement" }).status,
    ).toBe(504)
    expect(
      errorOfDatabase({ code: "XX000", message: "parse error - invalid geometry" })
        .status,
    ).toBe(400)
    expect(
      errorOfDatabase({
        code: "XX000",
        message: "geometry requires more points",
        hint: '"POLYGON((0 0,1 1))" <-- parse error at position 18 within geometry',
      }).status,
    ).toBe(400)
    expect(
      errorOfDatabase({ code: "42P01", message: "relation does not exist" }).status,
    ).toBe(500)
  })
})
