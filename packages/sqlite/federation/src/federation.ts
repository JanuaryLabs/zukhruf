import type {
  DatabaseSync,
  DatabaseSyncOptions,
  SQLOutputValue,
  SQLTagStore,
} from 'node:sqlite';

import { quoteIdentifier } from '@zukhruf/sql/sqlite';
import { open } from '@zukhruf/sqlite-open';

import { TooManyDatabasesError } from './too-many-databases-error.ts';

// The read-only handle a statement runs on. It names each database as a
// schema, as in mail.messages.
export type Query = Pick<SQLTagStore, 'all' | 'get'>;

// Column positions preserve duplicate names, and headings survive empty results.
export type QueryResult = {
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<number, SQLOutputValue>>[];
};

// The host's port: the path of the SQLite file a name stands for, or
// undefined when the host has no database by that name.
export type Locate = (name: string) => string | undefined;

// readBigInts gives each integer as a bigint: an INTEGER of SQLite holds 64
// bits, and a number holds one exactly only up to 2^53.
export type FederationOptions = Pick<
  DatabaseSyncOptions,
  'timeout' | 'readBigInts'
> & {
  readonly main: string | { readonly name: string };
  readonly locate: Locate;
};

// One read-only handle over main and every database the host can locate, past
// the limit on how many one SQLite connection attaches at once. Main stays
// open; each statement attaches and detaches the additional databases it names.
export class Federation implements Disposable {
  readonly sql: Query;
  // Registers a function of SQL on the connection, as the function method of
  // node:sqlite does. It is connection-local SQL, as a temporary view is, and
  // stays until the handle closes. An error it throws fails the statement.
  readonly function: DatabaseSync['function'];
  readonly #connection: DatabaseSync;
  readonly #locate: Locate;

  constructor({ main, locate, ...options }: FederationOptions) {
    this.#locate = locate;
    if (typeof main !== 'string') {
      const path = locate(main.name);
      if (path === undefined)
        throw new Error(`Unknown main database ${main.name}`);
      main = path;
    }
    this.#connection = open(main, {
      ...options,
      readOnly: true,
    });
    this.function = this.#connection.function.bind(this.#connection);
    const store = this.#connection.createTagStore();
    this.sql = {
      all: (strings, ...values) =>
        this.#statement(() => store.all(strings, ...values)),
      get: (strings, ...values) =>
        this.#statement(() => store.get(strings, ...values)),
    };
  }

  // Loads connection-local SQL, such as a file defining temporary views.
  // SQLite resolves the databases those views name when a query reads them.
  exec(sql: string): void {
    this.#connection.exec(sql);
  }

  // Runs one SQL string, discovering additional databases from qualified names.
  // SQLite judges the tail: comments and empty statements are allowed, but a
  // second statement, even malformed, is rejected before the first executes.
  query(sql: string): QueryResult {
    return this.#statement(() => {
      const statement = this.#connection.prepare(sql);
      // SQLite compiles no statement from a tail of spaces, comments and
      // semicolons: Node then refuses the prepare, and Bun gives a statement
      // that fails when it is read. An error of SQLite means that the tail
      // holds a statement that does not compile.
      let another: boolean;
      try {
        const tail = sql.slice(statement.sourceSQL.length);
        another = this.#connection.prepare(tail).sourceSQL !== '';
      } catch (error) {
        another =
          Error.isError(error) &&
          'code' in error &&
          error.code === 'ERR_SQLITE_ERROR';
      }
      if (another) throw new Error('Run one SQL statement at a time');
      statement.setReturnArrays(true);
      return {
        columns: statement.columns().map(({ name }) => name),
        rows: statement.all(),
      };
    });
  }

  // SQLite says which database is missing, so the statement is never parsed
  // here. A name the host cannot locate, or a table its database lacks, fails
  // as the statement would. No additional database stays attached, so the next
  // statement asks the host again where each additional database is.
  #statement<Result>(run: () => Result): Result {
    const attached: string[] = [];
    try {
      for (;;) {
        try {
          return run();
        } catch (error) {
          const name = missingDatabase(error);
          if (name === undefined || attached.includes(name)) throw error;
          const path = this.#locate(name);
          if (path === undefined) throw error;
          const { attach: limit } = this.#connection.limits;
          if (attached.length === limit)
            throw new TooManyDatabasesError(limit, [...attached, name]);
          this.#connection
            .prepare(`ATTACH DATABASE ? AS ${quoteIdentifier(name)}`)
            .run(path);
          attached.push(name);
        }
      }
    } finally {
      for (const name of attached)
        this.#connection.exec(`DETACH DATABASE ${quoteIdentifier(name)}`);
    }
  }

  [Symbol.dispose](): void {
    this.#connection.close();
  }
}

// Table errors name the schema directly. PRAGMA errors carry a SQL token:
// SQLite preserves identifier quoting, and table-valued PRAGMAs quote it
// as a string. Decode that token, without parsing the statement itself.
function missingDatabase(error: unknown): string | undefined {
  if (!Error.isError(error)) return undefined;
  const token = /^unknown database (.+)$/s.exec(error.message)?.[1];
  if (token === undefined)
    return /^no such table: ([^.]+)\./.exec(error.message)?.[1];
  const quote = token[0];
  if (quote === '[') return token.slice(1, -1);
  if (quote === '"' || quote === "'" || quote === '`')
    return token.slice(1, -1).replaceAll(quote + quote, quote);
  return token;
}
