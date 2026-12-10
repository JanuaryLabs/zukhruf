import { addAbortListener } from 'node:events';

import mssql from 'mssql';

import { requestFailure } from './sqlserver-error.ts';
import type {
  SqlServerParameters,
  SqlServerRow,
} from './sqlserver-queryable.ts';

/**
 * Sends one statement with its named parameters through `request.query`, so
 * it runs inside sp_executesql and a SET option or a #temp table ends with it.
 * An abort calls `request.cancel()`; the promise settles when mssql ends the
 * request, so the caller races it with the signal.
 */
export async function send(
  request: mssql.Request,
  sql: string,
  parameters: SqlServerParameters,
  signal: AbortSignal | undefined,
): Promise<readonly SqlServerRow[]> {
  for (const [name, value] of Object.entries(parameters)) {
    // mssql sends a Date as DateTime (mssql/lib/shared.js:38), which rounds to
    // 1/300 s; every other value keeps mssql's type (shared.js:46-98).
    if (value instanceof Date) request.input(name, mssql.DateTime2(7), value);
    else request.input(name, value);
  }
  using _cancel =
    signal === undefined
      ? undefined
      : addAbortListener(signal, () => request.cancel());
  try {
    const result = await request.query<SqlServerRow>(sql);
    // mssql gives no recordset when the statement gives no result set
    // (mssql/lib/base/request.js:543, `recordsets && recordsets[0]`).
    return result.recordset ?? [];
  } catch (error) {
    throw requestFailure(error);
  }
}
