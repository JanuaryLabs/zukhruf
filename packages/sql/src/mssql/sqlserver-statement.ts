import { addAbortListener } from 'node:events';

import type mssql from 'mssql';

import { untilAborted } from '@zukhruf/async';

import {
  SqlServerConnectionClosedError,
  mapDriverError,
} from '../sqlserver/sqlserver-error.ts';
import type {
  SqlServerParameters,
  SqlServerRow,
} from '../sqlserver/sqlserver-queryable.ts';
import type { MssqlModule } from './mssql-module.ts';

/**
 * Sends one statement with its named parameters through `request.query`, so
 * it runs inside sp_executesql and a SET option or a #temp table ends with it.
 * An abort calls `request.cancel()`; the promise settles when mssql ends the
 * request, so the caller races it with the signal.
 */
export async function send(
  driver: MssqlModule,
  request: mssql.Request,
  sql: string,
  parameters: SqlServerParameters,
  signal: AbortSignal | undefined,
): Promise<readonly SqlServerRow[]> {
  bind(driver, request, parameters);
  using _cancel =
    signal === undefined
      ? undefined
      : addAbortListener(signal, () => request.cancel());
  try {
    // mssql gives no recordset when the statement gives no result set
    // (mssql/lib/base/request.js:543, `recordsets && recordsets[0]`), which
    // @types/mssql leaves out.
    const result: { readonly recordset?: readonly SqlServerRow[] } =
      await request.query<SqlServerRow>(sql);
    return result.recordset ?? [];
  } catch (error) {
    throw mapDriverError(error);
  }
}

/**
 * Sends one ad hoc batch through `request.batch`, with no parameters and not
 * in sp_executesql, so a SET option, a #temp table and EXECUTE AS stay on the
 * session after it (ADR 0019). Gives the rows of each result set, as mssql's
 * `recordsets`; an abort cancels the request, as `send` does.
 */
export async function batch(
  request: mssql.Request,
  sql: string,
  signal: AbortSignal | undefined,
): Promise<readonly (readonly SqlServerRow[])[]> {
  using _cancel =
    signal === undefined
      ? undefined
      : addAbortListener(signal, () => request.cancel());
  try {
    return (await request.batch<SqlServerRow>(sql)).recordsets;
  } catch (error) {
    throw mapDriverError(error);
  }
}

/** A statement that runs in mssql's stream mode (ADR 0015). */
export interface StreamedStatement {
  /** The rows of its first result set, as the server sends them. */
  readonly rows: AsyncGenerator<SqlServerRow, void, undefined>;
  /**
   * Resolves when mssql ends the request, with the driver's errors of the
   * request: until then its connection is not free.
   */
  readonly ended: Promise<readonly unknown[]>;
}

/** Marks, among the rows, where a second result set starts. */
const LATER_RESULT_SET = Symbol('a later result set');

/**
 * Sends one statement at once, as `send` does, in mssql's stream mode
 * (`request.toReadableStream`): the server sends rows only as fast as the
 * reader takes them. A reader that leaves early, or an abort, cancels the
 * request. The rows of a later result set are dropped and the statement runs
 * to its end, as `query` runs it.
 */
export function stream(
  driver: MssqlModule,
  request: mssql.Request,
  sql: string,
  parameters: SqlServerParameters,
  signal: AbortSignal | undefined,
): StreamedStatement {
  bind(driver, request, parameters);
  const readable = request.toReadableStream();
  // mssql ends every request in stream mode with 'done', one that failed or
  // that was cancelled too, and emits each failure as 'error' before it
  // (mssql/lib/base/request.js:566-574).
  const { promise: ended, resolve } =
    Promise.withResolvers<readonly unknown[]>();
  const failures: unknown[] = [];
  request.on('error', (error: unknown) => {
    failures.push(error);
    // tedious fails the request when the session ends, but does not stop the
    // parser of the last message that the server sent: when the parser
    // reaches its end, it calls back a request that is gone and throws out
    // of the process (tedious/lib/connection.js:2840-2858, :2868-2874). The
    // back pressure of the stream holds that parser behind the reader, and
    // mssql resumes a paused request when its stream ends
    // (mssql/lib/base/request.js:455-461). A pause after that keeps the
    // parser where it is; the connection is not used again.
    if (mapDriverError(error) instanceof SqlServerConnectionClosedError)
      request.pause();
  });
  let finished = false;
  request.once('done', () => {
    finished = true;
    resolve(failures);
  });
  // mssql emits 'recordset' when a result set starts, before its first row
  // (mssql/lib/tedious/request.js:659-675).
  let sets = 0;
  request.on('recordset', () => {
    sets += 1;
    if (sets === 2) readable.push(LATER_RESULT_SET);
  });
  // In stream mode the promise resolves when the request ends, failed too.
  void request.query(sql);

  async function* rows(): AsyncGenerator<SqlServerRow, void, undefined> {
    // Ends the stream at an abort. The reader gets the reason of the signal in
    // its place, which can be a value that is no Error.
    const interrupted = new Error('The signal aborted the statement');
    using _abort =
      signal === undefined
        ? undefined
        : addAbortListener(signal, () => {
            readable.destroy(interrupted);
          });
    try {
      for await (const row of readable) {
        // Leaving the loop destroys the stream, and mssql then lets the
        // request run to its end and drops its rows.
        if (row === LATER_RESULT_SET) break;
        yield row;
      }
      // A failure in the first result set ended the stream with it; one after
      // it comes here.
      const late = await untilAborted(ended, signal);
      if (late.length > 0) throw late[0];
    } catch (error) {
      throw mapDriverError(error === interrupted ? signal?.reason : error);
    } finally {
      // A reader that left early, or an abort: the server stops the statement.
      if (!finished) request.cancel();
    }
  }
  return { rows: rows(), ended };
}

function bind(
  driver: MssqlModule,
  request: mssql.Request,
  parameters: SqlServerParameters,
): void {
  for (const [name, value] of Object.entries(parameters)) {
    // mssql sends a Date as DateTime (mssql/lib/shared.js:38), which rounds to
    // 1/300 s; every other value keeps mssql's type (shared.js:46-98).
    if (value instanceof Date) request.input(name, driver.DateTime2(7), value);
    else request.input(name, value);
  }
}
