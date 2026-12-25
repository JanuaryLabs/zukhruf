# The oracle gives an error without the parameters that PGlite puts on it

Status: Accepted 2026-12-25 (backlog #2892).

Decision-makers: the zukhruf session 95ff03ec, from the run of pg-boss 12.39.0 on a PostgreSQL 17.12 server that is described below.

When a handler returns an output that jsonb cannot store, for example one with `\u0000`, pg-boss's `complete()` fails and pg-boss gives the error to `fail()` (`node_modules/pg-boss/dist/manager.js:725, 736-753`), which stores the error as the output of the job. What happens next depends on the driver:

- PGlite 0.6.1 puts `query`, `params` and `queryOptions` of the failed call on its error. `params` holds the output, so `fail()` sends the same `\u0000` again and is refused too. The job stays `active`, and the queue emits `error`.
- node-postgres 8.23.1, the driver that pg-boss itself uses, puts none of the three on its error. `fail()` succeeds: the job goes to `retry`, with the refusal as its output, and nothing is emitted.

On 2026-12-25 one probe ran the same handlers on pg-boss 12.39.0 over PGlite, on pg-boss over a PostgreSQL 17.12 server through its own pool, and on both forms of this package. For `\u0000` in a value, in a key and in a string, and for a lone surrogate, this package gave what pg-boss on the server gave, and only PGlite differed. In the other seven cases, among them an error with `\u0000` that the handler throws, all four gave the same states, events and counts of attempts.

## Decision

The oracle of the parity suite removes `params` from each error of PGlite before pg-boss sees it (`src/parity/backends.ts`). The other two fields stay, because they hold no value of the job. The package does not change. [ADR 0002](./0002-the-parity-suite-is-the-contract.md) holds for the rest: when a test fails, the fix goes into the package.

## Considered Options

- **Copy what pg-boss does over PGlite.** This package would then differ from pg-boss on a Postgres server. A job would stay `active` until it expires, 15 minutes by default, where the server's pg-boss tries it again at once.
- **Keep the oracle, and list the case as a divergence.** No parity test could then hold the behavior, and the README would name a divergence from a driver, not from pg-boss.
- **Remove the parameters in the oracle.** This option was selected.

## Consequences

- A program that runs pg-boss over PGlite itself sees the job stay `active`. A program that runs this package, or pg-boss on a server, sees the retry.
- The tests that build their own pg-boss over PGlite do not remove the parameters. None of them compares a refused output.

## Confirmation

- `src/parity/output.test.ts`, "retries a job whose handler returned …": three outputs that jsonb refuses, on the three backends. Without the removal, each one fails.
