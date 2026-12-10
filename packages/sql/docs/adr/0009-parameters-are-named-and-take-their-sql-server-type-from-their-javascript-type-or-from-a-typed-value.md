# Parameters are named, and take their SQL Server type from their JavaScript type or from a typed value

Superseded in part on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): mssql's `getTypeByValue` gives the type, and only a `Date` goes as `DateTime2(7)`. `SqlServerParameter` is `string | number | boolean | Date | Buffer | null`, and the typed value goes.

Status: Accepted 2026-12-10 (backlog #6882, #6531).

Amended on 2026-12-10, when retrieval moved onto the port (plan step 3): `SqlServerParameter` takes a `bigint` too, `string | number | bigint | boolean | Date | Buffer | null`. mssql 12.8.4 binds one by its value (`getTypeByValue`, `mssql/lib/shared.js:72-77`): `BIGINT` outside the int range, `INT` inside it, and tedious sends its exact digits. A `number` above 2^53 has lost its last digits before it is bound, so a store that keeps an exact 64-bit value, as retrieval's filter of a `bigint` (retrieval ADR 0009), passes a `bigint`; retrieval's `CAST(@pN AS BIGINT)` of the digits as text goes. The test `a bigint above 2^53 binds as an exact BIGINT and comes back with every digit` sends 2^53 + 1.

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

Today's ports type a parameter as `unknown`: `parameters: Readonly<Record<string, unknown>>` (`packages/checkpoint/src/sqlserver/sqlserver-checkpoint-store.ts:28`, #6531). A store can pass an object or an array, and each host adapter decides what the driver gets. tedious needs a type for each parameter (`addParameter(name, TYPES.X, value)`).

## Decision

- A parameter is named, and the SQL text writes it `@name`.
- `SqlServerParameter = string | number | bigint | boolean | Date | Uint8Array | null | SqlServerTypedValue`.
- The type comes from the JavaScript type:

  | JavaScript value | SQL Server type  |
  | ---------------- | ---------------- |
  | `string`         | `NVarChar(max)`  |
  | a safe integer   | `Int`            |
  | another `number` | `Float`          |
  | `bigint`         | `BigInt`         |
  | `boolean`        | `Bit`            |
  | `Date`           | `DateTime2(7)`   |
  | `Uint8Array`     | `VarBinary(max)` |

- A typed value `{ type, value }` names the type, from a closed union of SQL Server type names. A type that has a length, a precision or a scale carries it.
- Rows come back as `readonly Record<string, unknown>[]`, as today.

## Considered Options

- **Infer from the JavaScript type, with a typed value to name the type.** Chosen. Kysely infers (`kysely/dist/dialect/mssql/mssql-driver.js:332`), Knex infers (`_typeForBinding`, `lib/dialects/mssql/index.js:337`). Go has typed values in go-mssqldb (`mssql.VarChar`, `mssql.DateTime1`) and `driver.NamedValueChecker`; SqlClient has `SqlParameter` with `SqlDbType`.
- **`unknown`, as today.** The store's call compiles with any value, and the host decides at run time.
- **A type on every parameter, as tedious.** Each store call would name a type for a plain string.
- **Prisma's `ArgType{scalarType, dbType}` next to each value.** Prisma's engine makes them; a hand-written store would write them all.

## Consequences

- Change 3 that callers see: `Record<string, unknown>` becomes `Record<string, SqlServerParameter>`. An object or an array value is a type error: the caller stringifies JSON first.
- `@zukhruf/vectors` `toSql()` gives a string, so a vector goes as `NVarChar(max)` and the SQL casts it.
- Rows stay untyped; a store reads its columns as it does today.

## Confirmation

- Report `sqlserver-client-name-and-leaders.md`, table 3g, with the file and line of each leader.
- The tests to write: each JavaScript type in the table above goes to the server with its SQL Server type in the RPC parameter list, and comes back equal; an object value is a type error in a `*.test-d.ts` or `// @ts-expect-error` line.
