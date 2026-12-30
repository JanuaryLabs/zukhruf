# no-mssql and no-tedious are warnings until the hosts move onto @zukhruf/sql

Superseded in part on 2026-12-23 for the severity. `zukhruf/no-mssql` and `zukhruf/no-tedious` are errors in `base`, also in a repo that has not moved onto `@zukhruf/sql` ([ADR 0031](./0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)).

Status: Accepted 2026-12-10 (backlog #6882).

Amended on 2026-12-10 (zukhruf 1a04b038): zukhruf's `eslint.config.mjs` also turns `no-tedious` off for two test files that drive tedious itself: `packages/sql/src/sqlserver/sqlserver-data-source.test.ts` (it proves that `mapDriverError` reads tedious's errors; `tedious` is a devDependency of `@zukhruf/sql` for it) and `packages/mutex/src/testing/subjects/sqlserver.ts` (mutex's lease session over a tedious `Connection`, mutex ADR 0035). The code of `@zukhruf/sql` still imports no tedious.

Amended on 2026-12-30 (#9618): `@testrig/sqlserver`, of the testrig repo, is the SQL Server fixture of `@zukhruf/testing` as a package of its own, and it owns `no-mssql` too, for the reason of the next paragraph: the tests of `@zukhruf/sql` use it. The check that no other repo takes the name of an owner knows the repo of each scope.

Amended on 2026-12-10 (zukhruf 3e5b445d): zukhruf's `eslint.config.mjs` also turns `no-mssql` off for `packages/testing/src/databases/**`. The SQL Server fixture of `@zukhruf/testing` keeps mssql, because an import of `@zukhruf/sql` would make the nx task-graph cycle sql:build -> testing:build -> sql:build (root ADR 0001:33; testing ADR 0052). So the Confirmation line below on a file of `packages/testing/src/databases` now shows `zukhruf/no-mssql` off, not `warn`; a file of any other package still shows `warn`.

Decision-makers: Ezz, on the plan that builds `@zukhruf/sql` and on its step 7, these two bans (2026-12-10). The zukhruf session of 2026-12-10 that built the rules, on their severity and on the one place that turns `no-mssql` off.

`@zukhruf/sql` owns the SQL Server client: its `SqlServerDataSource` of `@zukhruf/sql/sqlserver` is built on mssql and owns only what mssql lacks ([sql ADR 0013](../../../sql/docs/adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)). Until now each host wrote its own client over mssql. The root-cause study of 2026-12-10 (`~/.claude/scratch/research/sqlserver-2026-12-10/sqlserver-knowledge-copies.md`, the row of the mssql adapter that implements the port) found 11 places that write an adapter over mssql, 2 of them in production code; the runtime report (`sqlserver-driver-runtime-root-cause.md`) found 12 pools that hosts create. Each one chose again a pinned session or a pool, a signal on each call, the timeouts and an error classifier, and several of them did not do each job. About 30 of the ~45 open runtime items of SQL Server in five repos came from that. A new adapter in a host repeats the defect, and a review sees it only when it knows the rule.

On 2026-12-10 these files imported mssql:

| Repo       | Files |
| ---------- | ----: |
| deepagents |    14 |
| zukhruf    |    13 |
| elt        |    10 |
| datahub    |     6 |
| text2sql   |     3 |

Each repo moves onto `@zukhruf/sql` in a migration of its own.

## Decision

`zukhruf/no-mssql` and `zukhruf/no-tedious` are two checks under their own keys in `base`, at `warn`, for all source files, tests included. `no-mssql` reports an import of `mssql` and of each of its subpaths, and `no-tedious` the same for `tedious`, the driver under mssql. Each reports a static import, a type-only import, a re-export and a literal dynamic import, as each ban of `importBanRule` does. The message of each tells the reader to reach SQL Server through `SqlServerDataSource` of `@zukhruf/sql/sqlserver`.

zukhruf's own `eslint.config.mjs` turns `no-mssql` off for `packages/sql/**`, the one place that wraps mssql. `no-tedious` stays on there too: the package does not import tedious.

## Considered Options

- **One pattern group of `no-restricted-imports` in `base`.** A repo that sets its own `no-restricted-imports` replaces the whole rule, and the ban with it ([ADR 0001](./0001-one-key-per-check.md)). This option was not selected.
- **One rule for both packages.** A repo that turns the ban off for its own wrapper of mssql would also allow tedious there, and the two have different exceptions: `packages/sql` imports mssql but not tedious. This option was not selected.
- **`error` in `base` now, as the other import bans are.** The lint of each repo in the table fails on its next update of `@zukhruf/eslint`, before its migration onto `@zukhruf/sql` is done. This option was not selected.
- **`off` in `base` until the hosts are clean, as `no-captured-assignment` is ([ADR 0007](./0007-no-captured-assignment-is-off-until-the-repos-are-clean.md)).** Then no reader and no agent sees a finding, and a new adapter over mssql passes review while the migrations run. This option was not selected.

## Consequences

- Each repo that extends `zukhruf/base` shows a warning at each import of mssql or tedious when it installs the release. No lint fails, as with `no-of-suffix` ([ADR 0018](./0018-no-of-suffix-is-a-warning-until-the-repos-redesign-their-findings.md)).
- `base` sets both rules to `error` when the hosts have moved onto `@zukhruf/sql`.
- A host that keeps an import of mssql for a reason of its own turns the rule off for that path in its own config, as zukhruf does for `packages/sql/**`.

## Confirmation

- `src/imports/no-mssql.test.ts` and `src/imports/no-tedious.test.ts` lint fixture files through `zukhruf/base`. Each proves the five reported forms and two imports that pass: a package whose name only starts with the banned one, and `@zukhruf/sql/sqlserver`.
- `npx eslint --print-config` on a file of `packages/testing/src/databases` shows `zukhruf/no-mssql` at `warn` (severity 1).
