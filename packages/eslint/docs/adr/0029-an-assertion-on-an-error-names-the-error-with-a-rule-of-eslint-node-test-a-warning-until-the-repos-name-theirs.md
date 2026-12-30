# An assertion on an error names the error, with a rule of eslint-node-test, a warning until the repos name theirs

Tests changed on 2026-12-30 (#11984): `config.test.ts` holds only `assert.throws` with no expected error, in a test file and in shipped source. The cases of `assert.rejects` and of a call that names its error are deleted, and so is the severity of the rule, which `src/strict-rules.test.ts` holds. `overrides.test.ts` no longer turns the rule off or raises a warning.

Superseded in part on 2026-12-25 (#3751, #7487, #10188) for the required peer. `eslint-node-test` is a dependency of the package, as `eslint-plugin-import-x` is, so a repo with `legacy-peer-deps=true` does not add it ([ADR 0036](./0036-the-lint-plugins-and-parsers-are-dependencies-and-the-host-owns-seven-peers.md)).

Superseded in part on 2026-12-24 (#9839) for the number of rules. `tests` turns on the recommended rules of the plugin, without four of them ([ADR 0034](./0034-the-presets-take-the-strict-community-sets-as-errors-without-the-rules-of-an-off-list-that-only-gets-shorter.md)).

Superseded in part on 2026-12-23 for the severity. `node-test/require-throws-expectation` is an error in `tests`, and the entry in zukhruf's `eslint.config.mjs` is gone ([ADR 0031](./0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)).

Status: Accepted 2026-12-23.

Decision-makers: Ezz, on a rule. He first chose no rule, and changed that on the same day: "rules are better than items or instructions, because a rule makes everyone follow the guidance". The zukhruf session of 2026-12-23 on the rest, from the measurements and probes below.

`await assert.rejects(work)` passes on any error. When the work fails for another reason than the one the test is about, such as a wrong path or a type error in the arrange step, the test still passes.

On 2026-12-23, a judge read a sample of 40 such assertions from Ezz's repos. 27 were weak: another error could hide a bug. 13 were fine, because other lines of the test prove which error came. So "is this assertion weak?" is not a question for a rule: a report on each of the 40 would be wrong for 13.

"Does this assertion name its error?" is a question for a rule, and its answer is exact. The name does no harm in a test that is fine without it, and it is what the tests already do: 2,328 of the 2,386 calls of `assert.rejects` and `assert.throws` in zukhruf and elt named their error before the rule was on.

## Decision

`zukhruf/tests` registers the plugin `eslint-node-test` under the prefix `node-test`, in the block that has only plugins, and sets `node-test/require-throws-expectation` to `warn` for the test files and the test support. The rule reports `assert.rejects` and `assert.throws` with no second argument, or with one that `node:assert` reads as none (`undefined`, `null`) or refuses (`{}`). A class, a `RegExp`, an object with a field, and a function pass.

- **A plugin's rule, not our own.** The rule answers the question as we ask it, and the author of `eslint-plugin-unicorn` maintains it. It finds `assert` by its import, so it also reads a test whose `test` is from `@zukhruf/parameterized-test`.
- **One of its 94 rules.** This decision answers one question, with a measurement for it. Some of the other rules ask what a rule of `tests` asks already, and two rules on one line give two findings. Another rule of the plugin needs its own decision.
- **The plugin is a required peer**, as `eslint-plugin-import-x` is, because `@zukhruf/eslint` loads it for each host.

zukhruf's own `eslint.config.mjs` sets the rule to `error`. Each assertion in its tests names its error since the day that the rule was added.

`tests` sets the rule to `error` when the repos that extend it have no findings. The entry in zukhruf's `eslint.config.mjs` then goes.

## Considered Options

- **No rule, and a backlog item for the weak assertions.** This was the first choice. An item fixes the assertions of one day, and the next test can repeat them. This option was not selected.
- **A rule that reports only a weak assertion.** It must know which other lines of a test prove the error, and the judge needed the whole test, and often the code under test, to know that. This option was not selected.
- **A rule of our own under `tests/`.** It is a second copy of a maintained rule. This option was not selected.
- **The `recommended` config of the plugin.** It turns on many rules that nobody measured in the repos. This option was not selected.
- **`error` in `tests` now.** The lint of each repo that has such an assertion fails on the next update of `@zukhruf/eslint`. This option was not selected.

## Consequences

- Each repo that extends `zukhruf/tests` shows the warnings when it installs the release. The lint of a repo that passes `--max-warnings 0` fails.
- npm installs the plugin with `@zukhruf/eslint`. A repo with `legacy-peer-deps=true` adds it to its devDependencies.
- A repo that registers another copy of the plugin under `node-test` gets `Cannot redefine plugin "node-test"`.
- An error whose text belongs to an engine or an operating system is named by its class, its `name` or its `code`. A test that names such a text fails when the engine changes it.
- The rule does not see `t.assert.rejects(work)` of the test context when `test` is from `@zukhruf/parameterized-test`: it follows the context only from an import of `node:test`. No test of zukhruf has such a call on 2026-12-23.
- `assert.throws(work, 'text')` passes, and it names no error: `node:assert` reads the text as the message of the assertion. The plugin has another rule for it, `no-assert-throws-string`, which is off. No test of zukhruf has the form on 2026-12-23.
- `{ name: 'Error' }` passes too, and it says little. The rule asks for a name, and a reader judges if it is a good one.

## Confirmation

- `src/test-files/config.test.ts` lints a test file with a host config that extends `zukhruf/tests`. `assert.rejects` and `assert.throws` with no expected error each give one finding, the same calls in shipped source give none, and a call that names its error gives none. The first two failed before the change. The same file proves that the config gives the rule as a warning.
- `src/overrides/overrides.test.ts` turns the rule off in a host block, and the check of [ADR 0021](./0021-a-host-config-cannot-weaken-a-preset-rule.md) reports it. The raise to `error` is not a finding. The check compares the rules of a file by their full names, so it needs no change for the rule of another plugin.
- On 2026-12-23, the rule alone over the 1,086 test files of zukhruf reported 28 places before the last of them were named, and 0 after.
