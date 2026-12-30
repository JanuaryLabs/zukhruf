/** An error that Postgres sent, with its SQLSTATE (ADR 0012). */
export class PostgresError extends Error {
  readonly sqlState: string;
  /** The SQLSTATE is on Npgsql's list of transient errors: the same work can succeed when it runs again. */
  readonly isTransient: boolean;
  override readonly cause: unknown;

  constructor(sqlState: string, message: string, cause: unknown) {
    super(message, { cause });
    this.name = new.target.name;
    this.sqlState = sqlState;
    this.isTransient = TRANSIENT.has(sqlState);
    this.cause = cause;
  }
}

/** A value is too long for its column: 22001. */
export class PostgresLengthMismatchError extends PostgresError {}
/** A value is out of range for its type: 22003. */
export class PostgresValueOutOfRangeError extends PostgresError {}
/** A value has the wrong text for its type: 22P02. */
export class PostgresInvalidInputValueError extends PostgresError {}
/** A duplicate key: 23505. */
export class PostgresUniqueConstraintViolationError extends PostgresError {}
/** A NULL in a NOT NULL column: 23502. */
export class PostgresNullConstraintViolationError extends PostgresError {}
/** A foreign key refuses the change: 23503. */
export class PostgresForeignKeyConstraintViolationError extends PostgresError {}
/** A RESTRICT action refuses the change: 23001. */
export class PostgresRestrictViolationError extends PostgresError {}
/** The database is not there: 3D000. */
export class PostgresDatabaseDoesNotExistError extends PostgresError {}
/** The role may not reach the database: 28000. */
export class PostgresDatabaseAccessDeniedError extends PostgresError {}
/** The password is wrong: 28P01. */
export class PostgresAuthenticationFailedError extends PostgresError {}
/** A serialization failure or a deadlock: 40001, 40P01. */
export class PostgresTransactionWriteConflictError extends PostgresError {}
/** The table or view is not there: 42P01. */
export class PostgresTableDoesNotExistError extends PostgresError {}
/** The column is not there: 42703. */
export class PostgresColumnNotFoundError extends PostgresError {}
/** CREATE DATABASE of a name that exists: 42P04. */
export class PostgresDatabaseAlreadyExistsError extends PostgresError {}
/** The server has no free connection: 53300. */
export class PostgresTooManyConnectionsError extends PostgresError {}

/** The network or the server ended the connection under the call, or the host ended the driver's pool (Prisma kind ConnectionClosed): the server sent no SQLSTATE. */
export class PostgresConnectionClosedError extends Error {
  override readonly name = 'PostgresConnectionClosedError';
  override readonly cause: unknown;

  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.cause = cause;
  }
}

/** A call of a transaction after its end (Prisma kind TransactionAlreadyClosed): the server got nothing. Also `transaction()` itself, after the work's own COMMIT or ROLLBACK (rows can be stored then), or when a helper that the work did not wait for sent another statement. */
export class PostgresTransactionAlreadyClosedError extends Error {
  override readonly cause: unknown;

  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = new.target.name;
    this.cause = cause;
  }
}

/** Each SQLSTATE of a kind of Prisma's mapDriverError (@prisma/adapter-pg 7.10.1, dist/index.mjs:419-535). */
const KINDS = new Map<string, typeof PostgresError>([
  ['22001', PostgresLengthMismatchError],
  ['22003', PostgresValueOutOfRangeError],
  ['22P02', PostgresInvalidInputValueError],
  ['23505', PostgresUniqueConstraintViolationError],
  ['23502', PostgresNullConstraintViolationError],
  ['23503', PostgresForeignKeyConstraintViolationError],
  ['23001', PostgresRestrictViolationError],
  ['3D000', PostgresDatabaseDoesNotExistError],
  ['28000', PostgresDatabaseAccessDeniedError],
  ['28P01', PostgresAuthenticationFailedError],
  ['40001', PostgresTransactionWriteConflictError],
  ['40P01', PostgresTransactionWriteConflictError],
  ['42P01', PostgresTableDoesNotExistError],
  ['42703', PostgresColumnNotFoundError],
  ['42P04', PostgresDatabaseAlreadyExistsError],
  ['53300', PostgresTooManyConnectionsError],
]);

// The case list of Npgsql's PostgresException.IsTransient
// (src/Npgsql/PostgresException.cs:205-238), by PostgresErrorCodes.cs.
const TRANSIENT = new Set([
  '53000',
  '53100',
  '53200',
  '53300',
  '53400',
  '57P03',
  '58000',
  '58030',
  '40001',
  '40P01',
  '55P03',
  '55006',
  '55000',
  '08000',
  '08003',
  '08006',
  '08001',
  '08004',
  '08007',
  '57P01',
  '57P02',
  '57P05',
]);

/**
 * The codes of a connection that ended under a call or before it:
 *
 * - ECONNRESET: Node's, which pg gives as it is and Prisma's pg adapter maps
 *   to ConnectionClosed (@prisma/adapter-pg 7.10.1, dist/index.mjs:554-557).
 * - CONNECTION_CLOSED: postgres.js's, when the network or the server ended
 *   the connection; its cause is the socket's error
 *   (postgres/src/connection.js:841).
 * - CONNECTION_ENDED: postgres.js's, for a query after `sql.end()`
 *   (postgres/src/pool.js:81, :686, :808), as mssql's ECONNCLOSED marks a
 *   call on a pool that is closed (ADR 0013).
 * - CONNECTION_DESTROYED: postgres.js's, when `sql.end({ timeout })` ran out
 *   and destroyed the connections (postgres/src/pool.js:186, :826,
 *   postgres/src/connection.js:841), or a connect that the pool's end
 *   stopped (postgres/src/startup.js:34). postgres.js also destroys a
 *   connection whose cancel got no answer, with CANCEL_UNANSWERED as the
 *   cause (postgres/src/connection.js:730, :753, :773); that cancel comes
 *   from an abort, and the adapter rejects with the signal's reason first.
 */
const CLOSED = new Set([
  'ECONNRESET',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
]);

/**
 * The package's error of an error that a Postgres driver threw, named after
 * Prisma's mapDriverError (ADR 0012): an error that the server sent gives the
 * class of its SQLSTATE, or `PostgresError`, and a connection that ended gives
 * `PostgresConnectionClosedError`. Any other value comes back as it is.
 *
 * pg's DatabaseError (pg-protocol/dist/parser.js:306-308) and postgres.js's
 * PostgresError (postgres/src/protocol.js:377-407) both carry the server's
 * `severity` and the SQLSTATE in `code`. postgres.js copies an error for each
 * query with Object.create (postgres/src/connection.js:1510-1515), so the copy
 * fails Error.isError and the check reads the fields.
 */
export function mapDriverError(error: unknown): unknown {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('code' in error) ||
    !('message' in error) ||
    typeof error.message !== 'string'
  )
    return error;
  if (
    'severity' in error &&
    typeof error.severity === 'string' &&
    typeof error.code === 'string'
  ) {
    const Kind = KINDS.get(error.code) ?? PostgresError;
    return new Kind(error.code, error.message, error);
  }
  if (typeof error.code === 'string' && CLOSED.has(error.code))
    return new PostgresConnectionClosedError(error.message, error);
  return error;
}
