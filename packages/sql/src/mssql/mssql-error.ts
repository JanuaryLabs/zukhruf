import type mssql from 'mssql';

import {
  LOGIN_REFUSALS,
  type SqlServerMessage,
  mapConnectError,
} from '../sqlserver/sqlserver-error.ts';
import type { MssqlModule } from './mssql-module.ts';

type TediousConnection = Parameters<
  NonNullable<mssql.config['beforeConnect']>
>[0];

/**
 * mssql's beforeConnect hook: it runs after mssql's own 'connect' listener is
 * added (mssql/lib/tedious/connection-pool.js:84, :125-127), so this listener
 * keeps the server's message beside the error before the rejection is read.
 */
export function keepLoginRefusal(connection: TediousConnection): void {
  let refusal: SqlServerMessage | undefined;
  // A login to a database that does not exist gives 4060 and then 18456; the
  // first message is the cause.
  connection.on('errorMessage', (message: SqlServerMessage) => {
    refusal ??= message;
  });
  connection.once('connect', (error?: Error) => {
    if (error && refusal) LOGIN_REFUSALS.set(error, refusal);
  });
}

/**
 * The lowest severity of a fatal error: SqlClient's `FATAL_ERROR_CLASS`
 * (Microsoft.Data.SqlClient, Parser/TdsEnums.cs:105). The server ends the
 * session after it sends one, as 596 (severity 21) after a KILL.
 */
const FATAL_SEVERITY = 20;

/**
 * mssql's beforeConnect hook (mssql/lib/tedious/connection-pool.js:125-127):
 * a connection that the server sent a fatal error never goes back to the
 * pool. The server ends its socket after the error, but tedious may read that
 * end after the request ended, and mssql's socket check then lends the dead
 * connection to the next call (ADR 0013). tedious emits each message of a
 * request on its connection before the request ends
 * (tedious/lib/token/handler.js:315). mssql's check refuses a connection that
 * has `hasError` in every mode (mssql/lib/tedious/connection-pool.js:132),
 * the mark that mssql itself sets on a socket error (:113-115), so tarn
 * destroys it at the next borrow. SqlClient dooms a connection in the same
 * case: an error of class 20 or more breaks it
 * (Parser/TdsParserStateObject.cs:2827, Parser/TdsParser.cs:1853-1871), and
 * its pool destroys a doomed connection when it comes back
 * (ConnectionPool/WaitHandleDbConnectionPool.cs:655-658).
 */
export function doomOnFatalError(connection: TediousConnection): void {
  connection.on('errorMessage', (message: SqlServerMessage) => {
    if (message.class >= FATAL_SEVERITY)
      Object.assign(connection, { hasError: true });
  });
}

/** The error of the pool's first connect: mssql's ConnectionError maps to its class, and any other error comes back as it is (ADR 0013). */
export function connectFailure(driver: MssqlModule, error: unknown): unknown {
  if (!(error instanceof driver.ConnectionError)) return error;
  return mapConnectError(error);
}
