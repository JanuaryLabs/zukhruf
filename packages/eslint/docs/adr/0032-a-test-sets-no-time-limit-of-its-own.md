# A test sets no time limit of its own, also none that is longer than the test target's

Status: Accepted 2026-12-24 (backlog #9837).

Decision-makers: Ezz, on the longer limits, on 2026-12-24: "Refuse longer ones too", to the question "Should the lint rule also refuse a test that sets a limit longer than the default 5 minutes?" The zukhruf session of 2026-12-24 had recommended to refuse only the shorter ones. It decided the rest: the name, an equal limit, and the way out.

The target of `@zukhruf/nx/test` gives each test a time limit with `--test-timeout`, 300 s by default. A test can set another one with its `timeout` option. Until now `tests/no-short-test-timeout` reported only a limit below the target's, because a short limit fails on a loaded runner and not on the code.

A longer limit has faults of its own:

- **A hang takes longer to fail.** The target's limit exists to end a hang, and the option raises it for that test.
- **It stays when its reason is gone.** The tests of the database cleanup in `@zukhruf/testing` had three limits of 600 s. The reason was a reaper that 88d9e0f1c deleted. The slowest of the tests took 93 s on CI. The limits stayed until a person read them (fcf146591).

A limit that equals the target's says nothing. The same file had six of them.

## Decision

`tests/no-short-test-timeout` becomes `tests/no-own-test-timeout`. It reports each `timeout` option of a test or a suite, whatever its value: shorter, longer, equal, or not a number literal. The old name has no alias, and the rule takes no options.

The rule reports only in a file that the target of `@zukhruf/nx/test` runs. In another file no such target sets a limit. The rule needs no number, so it reads only the patterns `testFile`, `viteConfig` and `vitestConfig` of the `test.json` of `@zukhruf/nx`.

**The way out is a target of its own.** A suite that needs longer gets a target with `--test-timeout` in its args, and file names that the `test` target does not run. The limit is then in the project's configuration, for the whole suite. `packages/vector-decisions/project.json` does this for `*.network.spec.ts`, and `packages/retrieval/project.json` for `*.azure.spec.ts`, each with 600 s.

## Considered Options

- **Report only a shorter limit, as before.** A longer limit then needs no reason, and nothing reports it when the reason is gone. Ezz decided against it.
- **Pass a limit that equals the target's.** It repeats a default, and it becomes a shorter or a longer limit when the target changes.
- **A rule of `eslint-node-test`.** The package has it already, but none of the 94 rules of version 1.0.1 reports a `timeout` option of a test.

## Consequences

- Each repo that extends `zukhruf/tests` and has the `@zukhruf/nx/test` entry gets an error for each longer or equal limit when it installs the release. A test that needs the time moves to a target of its own.
- The rule does not see an options object in a variable, as before.
- A child program that a test starts with plain `node --test` has no target and no limit. It keeps a limit of its own.

## Confirmation

- `src/test-files/no-own-test-timeout.test.ts` runs a shorter, an equal and a longer limit, and values that are not literals, through the rule tester. With the old rule, the equal limit gave no report and the test failed.
- A mutant of the rule that passes a limit above 300 s fails that test.
- The rule reported two places in zukhruf, both of 300 s: `shared-servers.integration.test.ts` of `@zukhruf/testing` and `index.test.ts` of `@zukhruf/parameterized-test`. Both limits are gone.
