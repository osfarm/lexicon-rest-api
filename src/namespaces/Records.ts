import { Ok, type Result } from "shulk"
import { API } from "../API"
import { OPEN_SCOPE } from "../access/Plan"
import { givesScope } from "../access/Scope"
import {
  MAXIMUM_LIMIT,
  parametersOfBody,
  parametersOfSearch,
  recordsQueryOf,
  type RecordsError,
} from "../records/Records"
import { readColumns, readRecords, readScope } from "../records/RecordsReader"
import type { Context } from "../types/Context"

// Reference data, replaced at most once a day
const OPEN_CACHE = "public, max-age=3600"
const RESERVED_CACHE = "private, max-age=3600"

const refusal = (error: RecordsError) =>
  Response.json(
    { error: { status: error.status, message: error.message } },
    { status: error.status, headers: { "Cache-Control": "no-store" } },
  )

// The format is part of the last segment: /records/registered_postal_codes.json
function tableOf(cxt: Context): string | undefined {
  const [table, format, ...rest] = cxt.params.table.split(".")

  return rest.length === 0 && (format === undefined || format === "json")
    ? table
    : undefined
}

async function parametersOf(
  cxt: Context,
): Promise<Result<RecordsError, Record<string, string[]>>> {
  const search = parametersOfSearch(new URL(cxt.request.url).searchParams)

  if (cxt.request.method !== "POST") {
    return Ok(search)
  }

  return cxt.request.json().then(
    (body) => parametersOfBody(body).map((fields) => ({ ...search, ...fields })),
    () => parametersOfBody(undefined),
  )
}

function accessDenial(cxt: Context, scope: string): RecordsError | undefined {
  if (givesScope(cxt.identity.scopes, scope)) {
    return undefined
  }

  return cxt.identity.kind === "anonymous"
    ? { status: 401, message: `These records need an API key carrying '${scope}'` }
    : { status: 403, message: `Your key does not carry the scope '${scope}'` }
}

async function records(cxt: Context): Promise<Response> {
  const table = tableOf(cxt)

  if (table === undefined) {
    return refusal({ status: 404, message: "Records are served as JSON only" })
  }

  const maximumLimit = Math.min(MAXIMUM_LIMIT, cxt.identity.plan.maxPageSize)
  const asked = (await parametersOf(cxt)).flatMap((parameters) =>
    recordsQueryOf(table, parameters, maximumLimit),
  )

  if (asked._state === "Err") {
    return refusal(asked.val)
  }

  const [columns, scope] = await Promise.all([
    readColumns(cxt.db, table),
    readScope(cxt.db, table),
  ])
  const denial = accessDenial(cxt, scope)

  if (columns.length === 0) {
    return refusal({ status: 404, message: `${table} is not in service` })
  }
  if (denial !== undefined) {
    return refusal(denial)
  }

  const page = await readRecords(
    cxt.db,
    asked.val,
    columns,
    cxt.identity.plan.statementTimeoutMs,
  )

  if (page._state === "Err") {
    return refusal(page.val)
  }

  return Response.json(
    {
      table,
      count: page.val.records.length,
      limit: asked.val.limit,
      next_offset: page.val.nextOffset,
      records: page.val.records,
    },
    { headers: { "Cache-Control": scope === OPEN_SCOPE ? OPEN_CACHE : RESERVED_CACHE } },
  )
}

export const Records = API.new().path("/records/:table", records)
