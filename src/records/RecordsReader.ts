import type { Pool, PoolClient } from "pg"
import { Err, Ok, type AsyncResult } from "shulk"
import { OPEN_SCOPE } from "../access/Plan"
import {
  errorOfDatabase,
  statementOf,
  type Column,
  type RecordsError,
  type RecordsQuery,
  type Statement,
} from "./Records"

const DB_SCHEMA = import.meta.env.DB_SCHEMA
const META_SCHEMA = import.meta.env.DB_META_SCHEMA ?? "lexicon_meta"

export type RecordsPage = Readonly<{
  records: Record<string, unknown>[]
  nextOffset: number | null
}>

/**
 * The columns of a table in service, in their order; none when it is not in service.
 */
export function readColumns(db: Pool, table: string): Promise<Column[]> {
  return db
    .query(
      `SELECT a.attname AS name, t.typname AS type
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_type t ON t.oid = a.atttypid
        WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum;`,
      [DB_SCHEMA, table],
    )
    .then(
      (result) => result.rows as Column[],
      () => [],
    )
}

/**
 * The scope the package holding a table asks for, as its manifest says; open
 * when no package in service names the table or the registry cannot be read.
 */
export function readScope(db: Pool, table: string): Promise<string> {
  return db
    .query(
      `SELECT coalesce(manifest->>'scope', $2) AS scope
         FROM "${META_SCHEMA}".packages
        WHERE manifest->'tables' @> jsonb_build_array(jsonb_build_object('name', $1::text))
        LIMIT 1;`,
      [table, OPEN_SCOPE],
    )
    .then(
      (result) => (result.rows[0]?.scope as string | undefined) ?? OPEN_SCOPE,
      () => OPEN_SCOPE,
    )
}

function asError(error: unknown) {
  const answer = errorOfDatabase(error as { code?: string })

  if (answer.status === 500) {
    console.error("Records could not be read:", (error as Error)?.message)
  }

  return answer
}

// The operators of PostGIS (&&) live in its schema: they are found through the search path
function runInTransaction(
  client: PoolClient,
  statement: Statement,
  timeoutInMs: number,
): AsyncResult<RecordsError, Record<string, unknown>[]> {
  return client
    .query(
      `BEGIN READ ONLY;
       SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutInMs))};
       SET LOCAL intervalstyle = 'iso_8601';
       SET LOCAL search_path = postgis, public;`,
    )
    .then(() => client.query(statement.text, statement.values))
    .then(
      (result) =>
        client.query("COMMIT;").then(
          () => Ok(result.rows),
          (error) => Err(asError(error)),
        ),
      (error) =>
        client.query("ROLLBACK;").then(
          () => Err(asError(error)),
          () => Err(asError(error)),
        ),
    )
}

/**
 * One page of records, read within the time the plan of the caller gives.
 */
export function readRecords(
  db: Pool,
  query: RecordsQuery,
  columns: readonly Column[],
  timeoutInMs: number,
): AsyncResult<RecordsError, RecordsPage> {
  if (!DB_SCHEMA) {
    return Promise.resolve(Err({ status: 500, message: "The schema of the data in service (DB_SCHEMA) is not set" }))
  }
  const statement = statementOf(query, columns, DB_SCHEMA)

  return db.connect().then(
    (client) =>
      runInTransaction(client, statement, timeoutInMs).then((result) => {
        client.release()

        return result.map((rows) => ({
          records: rows.slice(0, query.limit),
          nextOffset: rows.length > query.limit ? query.offset + query.limit : null,
        }))
      }),
    (error) => Err(asError(error)),
  )
}
