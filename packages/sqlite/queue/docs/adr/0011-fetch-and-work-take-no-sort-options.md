# fetch() and work() take no sort options

Status: Accepted 2026-12-15 (backlog #8448).

Decision-makers: Ezz. On 2026-12-15 he ruled: "Go, drop them", and callers that pass them change.

pg-boss 12.39.0 still declares `priority` and `orderByCreatedOn` in its `JobFetchOptions`, which `FetchOptions` and `WorkOptions` include, but it marks both `@deprecated`: "Ignored since 12.30.0, and removed in the next major. Jobs are always fetched in priority order" and "in creation order" (`node_modules/pg-boss/dist/types.d.ts:1067-1076`). Its fetch sorts by `priority desc, created_on` whatever they say (`plans.js:2538-2561`). It still checks that `priority` is a boolean (`attorney.js:375, 406`), and it emits a `DeprecationWarning` with the code `PGBOSS_DEP_FETCH_SORT` once per option when a fetch gets either one as `false` (`manager.js:161-167, 2073-2080`): "Remove it; it will be rejected in the next major." pg-boss names no replacement. The replacement is to give neither option.

Up to this decision, this package copied all three: it took the two options, ignored their values, checked the type of `priority` and emitted the same warning. Its root `eslint.config.mjs` then gave `@typescript-eslint/no-deprecated` an allow list for `packages/sqlite/queue/src/**`, because the copy read the options that pg-boss deprecated. [ADR 0021 of `@zukhruf/eslint`](../../../../eslint/docs/adr/0021-a-host-config-cannot-weaken-a-preset-rule.md) removes such exceptions.

## Decision

1. `FetchOptions` and `WorkOptions` of `JobQueue`, `SqliteJobQueue` and `SqliteJobQueueThread` are pg-boss's types without `priority` and `orderByCreatedOn` (`src/job-queue.ts`), and the package exports both, as it exports `StartOptions`. A call that names either option does not compile.
2. `fetch()` and `work()` do not read either option. A caller that is not checked by the types, for example one that sends parsed JSON, gets no `AssertionError` for a `priority` that is not a boolean and no `DeprecationWarning`: the option is an unknown key, as any other key that pg-boss does not know.
3. Jobs are fetched in priority, then creation order, as before and as on pg-boss.

## Considered Options

- **Keep the copy until pg-boss's next major removes the options.** Zero divergence holds for an untyped caller, but a typed caller can still pass options that do nothing, and the lint exception stays.
- **Reject the options now, as pg-boss's next major will.** It would copy an error that pg-boss 12.39.0 does not have and whose message no release of pg-boss gives yet.
- **Drop the options from the types and stop reading them.** This option was selected.

## Consequences

- This is a divergence from pg-boss 12.39.0 ([ADR 0002](./0002-the-parity-suite-is-the-contract.md)), for a call that the types refuse only: a `priority` that is not a boolean resolves here where pg-boss throws `AssertionError: priority must be a boolean`, and either option set to `false` emits no `PGBOSS_DEP_FETCH_SORT` warning here. The parity suite no longer runs those calls. The package accepts other divergences too, each in its own place: an older release leaves a newer file alone ([ADR 0006](./0006-the-file-records-the-release-that-made-its-schema-and-an-older-release-leaves-it-alone.md)), and a `startAfter` string outside the forms that this package resolves throws `UnsupportedStartAfterError` ([README](../../README.md#errors)).
- A host that passes either option in an object literal changes its call: it removes the option. A host that passes a variable of pg-boss's own `FetchOptions` or `WorkOptions` type compiles as before, since a wider object still fits; typed with this package's `FetchOptions` or `WorkOptions`, the variable refuses the options too.
- A `PgBoss` still satisfies `JobQueue`: its methods take the wider types.
- When pg-boss's next major removes the options, this package's types equal pg-boss's again, and the `Omit` in `src/job-queue.ts` goes.

## Confirmation

- `src/index.test.ts`, "refuses in its types the two sort options that pg-boss deprecated, on fetch and on work, and takes the other options": an `@ts-expect-error` on each option for `fetch` and `work` of `JobQueue` and of `SqliteJobQueueThread`. Eight mutants, each of which lets one option back into one method, were caught: four of the `Omit` in `src/job-queue.ts`, and four of the signatures of `fetch` and `work` in `src/thread/sqlite-job-queue-thread.ts` only (the write-test skill's `mutate.mjs`, TS2578, 2026-12-15).
- The parity suite runs the fetch order, the read of the options at `work()`, and the refusals of the other options, without the two sort options.
