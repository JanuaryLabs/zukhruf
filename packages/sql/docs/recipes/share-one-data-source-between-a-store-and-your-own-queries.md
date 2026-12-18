# Recipe: Share one data source between a store and your own queries

**Use case.** A host copies messages into its own SQL Server table, and keeps its progress in the checkpoint store of `@zukhruf/checkpoint`. It also runs its own queries and transactions. Without this package, the host writes an adapter over mssql for the store, sets mssql's time limits, maps `RequestError.number` by hand, and checks `@@TRANCOUNT` before a rollback after `XACT_ABORT`. With it, one `SqlServerDataSource` serves the store and the host's own code.

**What you need.** `SqlServerDataSource` of `@zukhruf/sql/mssql`, `SqlServerUniqueConstraintViolationError` of `@zukhruf/sql/sqlserver`, `SqlServerDatabase` of `@zukhruf/database/sqlserver`, `CheckpointStore` and `ConsumerGroup` of `@zukhruf/checkpoint`, and a SQL Server.

## The steps

1. Make one `SqlServerDataSource` with the server, the login and the database. `await using` closes its connections at the end.
2. Make the schema. Give the data source as it is to a `SqlServerDatabase` with that schema, and give the database to a `CheckpointStore`. The first claim makes the tables of the store.
3. Commit a checkpoint with a `write` that inserts a row of the host's own table. The `write` gets the database bound to the transaction of the commit.
4. Bound a query of your own with `AbortSignal.timeout`.
5. Run a transaction of your own, and catch the error kind that you expect.

## The program

This program needs a SQL Server. Start one in Docker:

```sh
export SQLSERVER_PASSWORD='Recipe-Passw0rd'
export SQLSERVER_PORT=1433
docker run -d --name sqlserver-recipe -e ACCEPT_EULA=Y \
  -e MSSQL_SA_PASSWORD="$SQLSERVER_PASSWORD" -p "$SQLSERVER_PORT:1433" \
  mcr.microsoft.com/mssql/server:2025-CU11-ubuntu-24.04
```

The program works in its own schema of `tempdb`, and drops the schema and its tables at the end. It commits one checkpoint with one message, runs a 5 s `WAITFOR` under a 500 ms signal, and inserts a duplicate key in a transaction.

```ts title="checkpoint-and-own-queries.ts"
import { randomBytes } from 'node:crypto';

import {
  CheckpointStore,
  ConsumerGroup,
  type Format,
} from '@zukhruf/checkpoint';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { SqlServerDataSource } from '@zukhruf/sql/mssql';
import { SqlServerUniqueConstraintViolationError } from '@zukhruf/sql/sqlserver';

type Position = { readonly above: number };
const positionFormat: Format<Position> = {
  version: 1,
  encode: (position) => position,
  decode: (version, json) => {
    if (version !== 1) throw new TypeError(`Unknown version ${version}`);
    return json as Position;
  },
};

await using dataSource = new SqlServerDataSource({
  server: 'localhost',
  port: Number(process.env.SQLSERVER_PORT),
  user: 'sa',
  password: process.env.SQLSERVER_PASSWORD,
  database: 'tempdb',
  options: { trustServerCertificate: true },
});

const schema = `recipe_${randomBytes(4).toString('hex')}`;
const insert = `INSERT INTO ${schema}.messages (id) VALUES (@id)`;
const ids = async () =>
  (await dataSource.query(`SELECT id FROM ${schema}.messages`, {})).map(
    (row) => row.id,
  );

await dataSource.query(`CREATE SCHEMA ${schema}`, {});
try {
  await dataSource.query(
    `CREATE TABLE ${schema}.messages (id int PRIMARY KEY)`,
    {},
  );
  const store = new CheckpointStore(
    new SqlServerDatabase(dataSource, { schema }),
  );
  const group = new ConsumerGroup('mail-copy', store);
  const inbox = { stream: 'messages', partition: 'inbox' };
  const context = await group.claim(inbox, positionFormat);
  await context.commit(
    { above: 1 },
    {
      write: async (transaction) => {
        await transaction.queryable.query(insert, { id: 1 });
      },
    },
  );
  const { checkpoint } = await group.claim(inbox, positionFormat);
  console.log('checkpoint', checkpoint, 'messages', await ids());

  const started = performance.now();
  await dataSource
    .query("WAITFOR DELAY '00:00:05'", {}, { signal: AbortSignal.timeout(500) })
    .catch((error: Error) => {
      const elapsed = Math.round(performance.now() - started);
      console.log(`${error.name} after ${elapsed} ms`);
    });

  await dataSource
    .transaction(async (transaction) => {
      await transaction.query(insert, { id: 2 });
      await transaction.query(insert, { id: 1 });
    })
    .catch((error: unknown) => {
      if (!(error instanceof SqlServerUniqueConstraintViolationError))
        throw error;
      console.log(error.name, error.number);
    });
  console.log('after the rollback, messages', await ids());
} finally {
  await dataSource.query(
    `DROP TABLE ${schema}.messages, ${schema}.zukhruf_checkpoint_states,
       ${schema}.zukhruf_checkpoints, ${schema}.zukhruf_schema_drift;
     DROP SCHEMA ${schema};`,
    {},
  );
}
```

Output of a run against the sources of the packages (one `CheckpointStore` over a `SqlServerDatabase`) on SQL Server 2025 CU11 (17.0.5065.9), 2026-12-17. The milliseconds change from run to run:

```
checkpoint { position: { above: 1 }, checkpointId: 1 } messages [ 1 ]
TimeoutError after 501 ms
SqlServerUniqueConstraintViolationError 2627
after the rollback, messages [ 1 ]
```

## What the output shows

- **Line 1.** The store made its tables and committed through the data source, with no adapter. The `write` ran on `transaction.queryable`, the transaction of the commit, so message 1 and checkpoint 1 committed together.
- **Line 2.** The statement had no time limit of its own ([ADR 0008](../adr/0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)). The signal aborted it at 500 ms. The package called mssql's `request.cancel()`, and the call rejected at once with `signal.reason`, a `TimeoutError`.
- **Line 3.** The duplicate key gave the error kind with its server number, 2627 ([ADR 0010](../adr/0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)). An mssql error class did not reach the program.
- **Line 4.** Message 2 is not there: the whole transaction rolled back. Every session runs with `XACT_ABORT ON`, so the server rolled it back at the error, and the package did not send a second rollback ([ADR 0013](../adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)).

## Things to know

- **The database takes the port.** `SqlServerDatabase` of `@zukhruf/database` takes `SqlServerQueryable` of this package, and a data source is one, so the host passes it as it is. Every store over that database runs its statements on it ([database README](../../../database/README.md)).
- **The options are mssql's config.** `port` and `options.trustServerCertificate` are mssql's own keys: the container listens on the port that you give it, and its certificate is self-signed, while mssql's `encrypt` is on. The type has no key for the settings that the package forces, such as `requestTimeout` ([README, "Built on mssql"](../../README.md#built-on-mssql)).
- **The host makes the schema.** The first operation of the store makes its tables and the ledger of schema-drift in the schema of the database, not the schema itself. The program drops the two tables of the store and the ledger, `zukhruf_schema_drift`, with its own table.
- **Each `query` is one `sp_executesql`.** A `SET` option or a `#temp` table ends with its statement, in a transaction too. The calls of one transaction run one at a time, in call order ([README, "Run a transaction"](../../README.md#run-a-transaction)).
