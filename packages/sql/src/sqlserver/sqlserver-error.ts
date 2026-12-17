import type mssql from 'mssql';

import type { MssqlModule } from './mssql-module.ts';

/**
 * The fields of a server message that mssql copies from tedious's
 * ErrorMessageToken (mssql/lib/error/request-error.js:29-35). tedious fills
 * each of them, and gives state and class as numbers, where @types/mssql types
 * them as optional strings.
 */
export interface SqlServerMessage {
  readonly message: string;
  readonly number: number;
  readonly state: number;
  readonly class: number;
  readonly procName: string;
  readonly lineNumber: number;
}

/** An error that SQL Server sent, with its number (ADR 0010, ADR 0013). */
export class SqlServerError extends Error {
  readonly number: number;
  readonly state: number;
  readonly severity: number;
  readonly procedure: string;
  readonly lineNumber: number;
  /** The number is on EF Core's list of transient errors: the same work can succeed when it runs again. */
  readonly isTransient: boolean;
  override readonly cause: unknown;

  constructor(message: SqlServerMessage, cause: unknown) {
    super(message.message, { cause });
    this.name = new.target.name;
    this.number = message.number;
    this.state = message.state;
    this.severity = message.class;
    this.procedure = message.procName;
    this.lineNumber = message.lineNumber;
    this.isTransient = TRANSIENT.has(message.number);
    this.cause = cause;
  }
}

/** A duplicate key: 2601, 2627, 1505. */
export class SqlServerUniqueConstraintViolationError extends SqlServerError {}
/** A foreign key refuses the change: 547. */
export class SqlServerForeignKeyConstraintViolationError extends SqlServerError {}
/** A NULL in a NOT NULL column: 515. */
export class SqlServerNullConstraintViolationError extends SqlServerError {}
/** The table or view is not there: 208. */
export class SqlServerTableDoesNotExistError extends SqlServerError {}
/** The column is not there: 207. */
export class SqlServerColumnNotFoundError extends SqlServerError {}
/** The server chose this transaction as the deadlock victim: 1205. */
export class SqlServerTransactionWriteConflictError extends SqlServerError {}
/** A commit or a rollback with no open transaction: 3902, 3903, 3971. */
export class SqlServerTransactionAlreadyClosedError extends SqlServerError {}
/** The server refused the login: 18456; 18470 the login is disabled, 18486 locked out, 18487 its password expired, 18488 its password must change. */
export class SqlServerAuthenticationFailedError extends SqlServerError {}
/** The database cannot be opened: 4060. */
export class SqlServerDatabaseDoesNotExistError extends SqlServerError {}
/** CREATE DATABASE of a name that exists: 1801. */
export class SqlServerDatabaseAlreadyExistsError extends SqlServerError {}
/** The server has no free connection: 5828. */
export class SqlServerTooManyConnectionsError extends SqlServerError {}
/** A value is too long for its column: 2628. */
export class SqlServerLengthMismatchError extends SqlServerError {}
/** A value cannot convert to uniqueidentifier: 8169. */
export class SqlServerInconsistentColumnDataError extends SqlServerError {}
/** A value is out of range for its type: Prisma's 57 numbers. */
export class SqlServerValueOutOfRangeError extends SqlServerError {}
/** The lock timeout of the session passed: 1222. */
export class SqlServerLockTimeoutError extends SqlServerError {}
/** The login has no permission: 229, 230, 262, 300. */
export class SqlServerPermissionDeniedError extends SqlServerError {}

/** The server or the network ended the session: SQL Server's 596, or the driver's ECONNRESET, EINVALIDSTATE, ECONNCLOSED or ESOCKET. The package does not borrow again. */
export class SqlServerConnectionClosedError extends Error {
  override readonly cause: unknown;

  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = new.target.name;
    this.cause = cause;
  }
}

/** A connect that reached no server (Prisma kind DatabaseNotReachable): the server sent no number. */
export class SqlServerDatabaseNotReachableError extends Error {
  override readonly cause: unknown;

  constructor(cause: mssql.ConnectionError) {
    super(cause.message, { cause });
    this.name = new.target.name;
    this.cause = cause;
  }
}

// The 57 numbers of Prisma's ValueOutOfRange kind
// (@prisma/adapter-mssql 7.10.1, dist/index.mjs, mapDriverError).
const VALUE_OUT_OF_RANGE = [
  108, 168, 183, 187, 220, 232, 236, 242, 244, 248, 294, 296, 298, 304, 517,
  535, 1007, 1080, 2386, 2568, 2570, 2579, 2742, 2950, 3194, 3250, 3606, 3995,
  4079, 4867, 6244, 6398, 6937, 6938, 6960, 7116, 7135, 7722, 7810, 7981, 8115,
  8165, 8351, 8411, 8727, 8729, 8968, 8991, 9109, 9204, 9526, 9527, 9746, 9813,
  9835, 9838, 9839,
];

/**
 * Each number of a kind of Prisma's mapDriverError, the other numbers of a
 * refused login, and our two own kinds.
 */
const KINDS = new Map<number, typeof SqlServerError>([
  [2601, SqlServerUniqueConstraintViolationError],
  [2627, SqlServerUniqueConstraintViolationError],
  [1505, SqlServerUniqueConstraintViolationError],
  [547, SqlServerForeignKeyConstraintViolationError],
  [515, SqlServerNullConstraintViolationError],
  [208, SqlServerTableDoesNotExistError],
  [207, SqlServerColumnNotFoundError],
  [1205, SqlServerTransactionWriteConflictError],
  [3902, SqlServerTransactionAlreadyClosedError],
  [3903, SqlServerTransactionAlreadyClosedError],
  [3971, SqlServerTransactionAlreadyClosedError],
  [18456, SqlServerAuthenticationFailedError],
  [18470, SqlServerAuthenticationFailedError],
  [18486, SqlServerAuthenticationFailedError],
  [18487, SqlServerAuthenticationFailedError],
  [18488, SqlServerAuthenticationFailedError],
  [4060, SqlServerDatabaseDoesNotExistError],
  [1801, SqlServerDatabaseAlreadyExistsError],
  [5828, SqlServerTooManyConnectionsError],
  [2628, SqlServerLengthMismatchError],
  [8169, SqlServerInconsistentColumnDataError],
  ...VALUE_OUT_OF_RANGE.map(
    (number) => [number, SqlServerValueOutOfRangeError] as const,
  ),
  [1222, SqlServerLockTimeoutError],
  [229, SqlServerPermissionDeniedError],
  [230, SqlServerPermissionDeniedError],
  [262, SqlServerPermissionDeniedError],
  // SQL Server 2022 and later send 300 before 297 for a server permission,
  // such as VIEW SERVER PERFORMANCE STATE.
  [300, SqlServerPermissionDeniedError],
]);

// The case list of EF Core's SqlServerTransientExceptionDetector.ShouldRetryOn,
// without 203: EF Core counts 203 only when its inner exception is a
// Win32Exception, and a 203 that the server sends is a name that is not a valid
// identifier, which the same work meets again.
const TRANSIENT = new Set([
  20, 64, 121, 233, 539, 601, 615, 617, 669, 921, 926, 927, 941, 952, 982, 988,
  997, 1203, 1204, 1205, 1215, 1216, 1221, 1222, 1232, 1404, 1413, 1421, 1438,
  1532, 1533, 1534, 1535, 1807, 2021, 2816, 3429, 3635, 3935, 3941, 3947, 3948,
  3950, 3953, 3957, 3960, 3966, 3980, 4060, 4117, 4184, 4221, 5280, 5529, 6292,
  7951, 8628, 8645, 8651, 9020, 9515, 9985, 10053, 10054, 10060, 10922, 10928,
  10929, 10930, 10936, 11001, 11539, 14355, 14817, 14868, 14906, 16528, 16554,
  16555, 17065, 17066, 17067, 17197, 17889, 18401, 18858, 19413, 19416, 19494,
  20041, 21503, 22225, 22226, 22335, 22353, 22355, 22358, 22427, 22430, 22491,
  22493, 22498, 22754, 22758, 22759, 22760, 22984, 25003, 25738, 25740, 30080,
  30085, 33123, 35216, 35218, 35256, 35293, 37202, 37327, 39025, 39108, 39110,
  39151, 39152, 40106, 40143, 40189, 40197, 40501, 40540, 40613, 40623, 40642,
  40648, 40671, 40675, 40890, 40903, 40918, 40938, 41301, 41302, 41305, 41325,
  41339, 41383, 41614, 41619, 41640, 41700, 41701, 41823, 41839, 41840, 42029,
  42108, 42109, 45153, 45156, 45157, 45161, 45179, 45182, 45319, 45547, 47132,
  47137, 47139, 49510, 49802, 49918, 49919, 49920, 49977, 49983,
]);

/**
 * The codes of a call on a session that the server or the network ended, on
 * tedious's error or on mssql's, which takes the code of tedious's error
 * (mssql/lib/error/mssql-error.js:13).
 *
 * - ECONNRESET: the socket ended under a running request. tedious makes the
 *   error (tedious/lib/connection.js:1482-1485) and fails the request with it
 *   (:2868-2874).
 * - EINVALIDSTATE: a request on a connection that tedious moved to its Final
 *   state, as the next request of a transaction after a KILL
 *   (tedious/lib/connection.js:2290-2295). The code also marks a second
 *   request on a busy connection, which mssql never sends: a pool lends a
 *   connection to one request, and a transaction refuses a second one
 *   (EREQINPROG, mssql/lib/base/transaction.js:72-73).
 * - ECONNCLOSED: mssql's code of a call on a pool that is closed
 *   (mssql/lib/base/request.js:350, mssql/lib/base/transaction.js:183).
 * - ESOCKET: mssql's documented code of a socket error (mssql README, Errors);
 *   tedious makes it (tedious/lib/connection.js:1466-1473) and emits it as
 *   the connection's 'error'. No test reaches it.
 */
const CLOSED = new Set([
  'ESOCKET',
  'ECONNCLOSED',
  'ECONNRESET',
  'EINVALIDSTATE',
]);

const KILL_STATE = 596;

/**
 * An error that the server sent: tedious's RequestError, which carries the
 * fields of the server's message (tedious/lib/token/handler.js:317-325), or
 * mssql's RequestError, which copies them (mssql/lib/error/request-error.js:27-35).
 * tedious's own errors, such as a cancel, carry no number.
 */
function serverMessage(error: unknown): error is Error & SqlServerMessage {
  return (
    Error.isError(error) &&
    'number' in error &&
    typeof error.number === 'number'
  );
}

type TediousConnection = Parameters<
  NonNullable<mssql.config['beforeConnect']>
>[0];

/**
 * The server's message of a refused login, by the error that tedious makes for
 * it. tedious emits the message and then rejects the login with an error that
 * carries no number (tedious/lib/token/handler.js:212-213), and mssql keeps that
 * error as the originalError of its ConnectionError.
 */
const LOGIN_REFUSALS = new WeakMap<object, SqlServerMessage>();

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

/** The error of the pool's first connect: the server's number when it refused the login, else no server was reached (ADR 0013). */
export function connectFailure(driver: MssqlModule, error: unknown): unknown {
  if (!(error instanceof driver.ConnectionError)) return error;
  const [refusal] = serverMessages(error);
  return refusal
    ? kindOf(refusal, error)
    : new SqlServerDatabaseNotReachableError(error);
}

/** The class of the server's number, or SqlServerError for a number that has none. */
function kindOf(message: SqlServerMessage, cause: unknown): SqlServerError {
  const Kind = KINDS.get(message.number) ?? SqlServerError;
  return new Kind(message, cause);
}

/**
 * The errors that the server sent for one request or one login, in the
 * server's order, or none when the error did not come from the server.
 *
 * - mssql's ConnectionError of a login that the server refused carries, as
 *   its originalError, tedious's error that `keepLoginRefusal` kept the
 *   server's message for. mssql makes it for the pool's first connection and
 *   for each connection that the pool makes later
 *   (mssql/lib/tedious/connection-pool.js:84-92), which a call meets when it
 *   borrows (ADR 0010). The error is found by that kept error, not by its
 *   class, so a host that never built a data source loads no mssql here
 *   (ADR 0018); any other ConnectionError carries no number.
 * - mssql's RequestError is the last of them, with the earlier ones in
 *   `precedingErrors` (mssql/lib/tedious/request.js:403-406, :625-627,
 *   :1043-1046). mssql sets the field only when the server sent errors and
 *   the request does not stream, and @types/mssql does not declare it.
 * - tedious's RequestError is the one error of a request
 *   (tedious/lib/token/handler.js:317-325).
 * - tedious's AggregateError holds those RequestErrors when the server sent a
 *   request more than one (tedious/lib/token/handler.js:326-327).
 */
function serverMessages(error: unknown): readonly SqlServerMessage[] {
  const refusal =
    Error.isError(error) && 'originalError' in error
      ? LOGIN_REFUSALS.get(Object(error.originalError))
      : undefined;
  if (refusal) return [refusal];
  if (error instanceof AggregateError)
    return error.errors.filter(serverMessage);
  if (!serverMessage(error)) return [];
  if (!('precedingErrors' in error && Array.isArray(error.precedingErrors)))
    return [error];
  return [...error.precedingErrors.filter(serverMessage), error];
}

/**
 * The package's error of an error that mssql or tedious threw, named after
 * Prisma's mapDriverError (ADR 0010): the package's own calls and a host's
 * adapter over tedious read errors through it. The first error of a request
 * gives the class and the number, as SqlClient's `SqlException.Number` is the
 * number of `Errors[0]`: the server sends the cause first, as 1505 before
 * 1750 "could not create constraint or index". A login that the server refused
 * when a call borrowed a new connection gives the class of its number, as the
 * pool's first connect does. A 596 among them, or a code of
 * a session that ended, gives `SqlServerConnectionClosedError`. Any other
 * value comes back as it is. The cause is the driver's error.
 */
export function mapDriverError(error: unknown): unknown {
  const messages = serverMessages(error);
  // 596, "the session is in the kill state": the server ended the session,
  // as a closed socket says when the KILL wins the race.
  const kill = messages.find(({ number }) => number === KILL_STATE);
  if (kill) return new SqlServerConnectionClosedError(kill.message, error);
  const [first] = messages;
  if (first) return kindOf(first, error);
  if (
    Error.isError(error) &&
    'code' in error &&
    typeof error.code === 'string' &&
    CLOSED.has(error.code)
  )
    return new SqlServerConnectionClosedError(error.message, error);
  return error;
}
