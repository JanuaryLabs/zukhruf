# A transaction gives the value of its work once it commits

Status: Accepted 2026-12-17 (backlog #9102).

Decision-makers: Ezz, on 2026-12-17. A host's lint (`zukhruf/no-captured-assignment`, an error in semantic-layer since its strictness pass) refused the only way that [ADR 0006](./0006-a-transaction-is-a-callback-that-commits-or-rolls-back-and-a-nested-transaction-is-a-savepoint.md) left to get a value out of a transaction: "The work writes what it reads to a variable of its caller." Asked to choose between a `transaction<T>` that gives the value and an exemption in the lint rule, he answered: "zoom out and understand why and if no reason then sure". ADR 0006 gave one reason for `Promise<void>`, the lint rule `island/no-generic-port`, and that rule's reason does not hold for this signature (below).

`island/no-generic-port` exists because "a generic response forces every test stub to assert into T or to return `any`" (`packages/eslint/src/island/no-generic-port.ts`). In `transaction<T>(work: (transaction) => Promise<T>): Promise<T>`, the T of the response is the T that the caller's callback gives. A stub of the port is `(work) => work(fakeTransaction)`: it gets its T from the callback and asserts nothing.

## Decision

- `transaction<T>(work: (transaction) => Promise<T>, options?): Promise<T>` on `SqlServerQueryable` and `PostgresQueryable`. It commits, then resolves with the value of the work. When the work throws, it rolls back and rejects with that error, as before. A nested transaction gives the value of its own work.
- `PostgresJsQueryable` boxes the value inside `sql.begin`, because `sql.begin` of postgres.js awaits each item of an array that its body gives (`postgres/src/index.js:299`), so an array the work gives comes back as the work gave it.
- `island/no-generic-port` of `@zukhruf/eslint` passes a pass-through generic: a type parameter of the response that the return type of a required callback parameter of the same signature also holds. It still reports a response that only the implementer could make (`get<T>(key: string): Promise<T>`), and a type parameter that only an input of another type carries (`read<T>(schema: Schema<T>): T`), because the rule reads syntax and cannot tell whether that type gives a T.

## Considered Options

- **The value of the work.** Chosen. Kysely (`transaction().execute(cb)`), Knex (`knex.transaction(cb)`) and postgres.js (`sql.begin(cb)`) give it, as ADR 0006 already recorded.
- **`Promise<void>`, and an exemption in `no-captured-assignment` for a transaction callback.** Every host would keep a mutable variable outside the callback, and the lint rule would have to know which callbacks run inside a transaction.
- **`Promise<void>`, and the host returns its value another way.** semantic-layer's glossary passed its values out through a `Promise.withResolvers` used as a box, and its alert check threw an error only to report "no row changed": a workaround in each host.

## Consequences

- Change that callers see: a host's stub of either port, written `async (work) => { await work(x) }`, no longer type-checks; it returns `work(x)`. In zukhruf, the stubs in the checkpoint Postgres contract test and the schema-drift Postgres declaration test changed so.
- `@zukhruf/database` keeps its own `transaction` that gives `Promise<void>` (its ADR 0003); whether it follows is a separate decision.
- ADR 0006 and ADR 0013 of this package, and checkpoint ADR 0011, are superseded in part by this ADR.

## Confirmation

- Tests: `island/no-generic-port allows a response that a required callback parameter gives` (packages/eslint/src/island/island.test.ts), with its reported cases; the transaction tests of `sqlserver-data-source.test.ts` and `postgres-queryable.test.ts` that the work's value comes back on commit, a throw still rolls back, and a nested transaction gives its value; 'a transaction gives the array that its work gave as it is, with a pending promise in it'.
- Gates on 2026-12-17: eslint 576 tests, sql 181, checkpoint 143, schema-drift 342 pass; lint, typecheck and api-report of the four packages pass.
