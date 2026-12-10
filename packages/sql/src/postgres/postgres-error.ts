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

/** The network or the server ended the connection under the call (Prisma kind ConnectionClosed): the server sent no SQLSTATE. */
export class PostgresConnectionClosedError extends Error {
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

/** The class of the kind of `sqlState`, or the base class when it has none. */
export function serverFailure(
  sqlState: string,
  message: string,
  cause: unknown,
): PostgresError {
  const Kind = KINDS.get(sqlState) ?? PostgresError;
  return new Kind(sqlState, message, cause);
}
