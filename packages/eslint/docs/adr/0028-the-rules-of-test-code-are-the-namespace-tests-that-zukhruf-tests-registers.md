# The rules of test code are the namespace tests, which the config zukhruf/tests registers

Tests changed on 2026-12-30 (#11984): `config.test.ts` no longer holds the host config that names `zukhruf/tests` in `extends`, nor the check that the `zukhruf` plugin has none of the 18 rules. The host config that spreads `zukhruf.configs['tests']` stays, and `composition.test.ts` still takes `zukhruf/tests` by name. `overrides.test.ts` turns `tests/no-monkey-patch` off only in the block named `tests/legacy`.

Amended on 2026-12-24: the namespace also holds two rules that report only in the tests of a server app. `zukhruf/tests` turns them on with the others, and each finds its scope from the linted file ([ADR 0033](./0033-the-black-box-tests-of-a-server-import-no-code-of-the-app-and-no-backing-service.md)).

Status: Accepted 2026-12-23.

Decision-makers: Ezz, on the move, on the condition that the rules target only test code. The zukhruf session of 2026-12-23 on the rest, from the checks and probes below.

The package began with one plugin and one namespace, `zukhruf`, so each rule on test code got a name under `zukhruf/`. [ADR 0008](./0008-modern-node-is-a-namespace-and-a-config.md) gave the first reason for a second namespace, and it applied that reason only to `modern-node`: top-level names do not show that some rules belong together. The rules on test code were not looked at again. There are 18 of them, and `zukhruf/no-monkey-patch` does not say that it is about tests.

The condition holds. On 2026-12-23, `calculateConfigForFile` of ESLint in zukhruf and in elt turned the 18 rules on only for test files, `src/testing` and `type-tests`. It turned them on for no shipped source, script, eval, benchmark or e2e file.

## Decision

The 18 rules are in a plugin of their own, `src/test-files/plugin.ts`, with the namespace `tests`. A finding says `tests/no-monkey-patch`. The `zukhruf` plugin does not have the rules, and there is no alias: two names for one rule are two keys, and an entry for one key does not change the other ([ADR 0001](./0001-one-key-per-check.md)).

- **The config keeps the name `zukhruf/tests`.** Its first block, which has only plugins, registers the plugin `tests` beside `zukhruf`. Thus a host that extends `zukhruf/tests` changes nothing in `extends` or `plugins`.
- **`no-vitest-globals` stays `zukhruf/no-vitest-globals`.** It reads the Vite and Vitest config files, not tests, so it does not meet the condition. The config `zukhruf/tests` still turns it on.
- **The plugin `tests` has no configs.** The check of [ADR 0021](./0021-a-host-config-cannot-weaken-a-preset-rule.md) knows a preset block by a name that starts with the namespace of a plugin. It now reads only the plugins that have configs. If not, a host block named `tests/legacy` counts as a block of the package, and the check does not see the rule that it turns off.

A new rule on test files or test support joins the namespace.

## Considered Options

- **A config `tests/recommended` that a host extends, as `island/recommended` is.** Each host must then import and register a second plugin, for the same rules on the same files. This option was not selected.
- **All 19 rules of the config under `tests/`.** The prefix then says "test code" for a rule that reads a config file. This option was not selected.
- **The names under `zukhruf/` as they are.** Nothing shows that the rules belong together, the reason of ADR 0008. This option was not selected.

## Consequences

After the upgrade, a repo sees this:

- A finding of one of the 18 rules has the prefix `tests/`. The rules, their severities and their files are the same.
- An entry in the repo's own config that sets an old name to `warn` or `error` stops ESLint: `Could not find "no-test-lifecycle-hooks" in plugin "zukhruf". Did you mean "tests/no-test-lifecycle-hooks"?` Change the prefix.
- An entry that sets an old name to `off` has no effect, and ESLint does not tell this. The rule reports again.
- A repo that registers another plugin under the key `tests` gets `Cannot redefine plugin "tests"`. It gives its plugin another key.

The older ADRs keep the old names.

## Confirmation

- `src/test-files/config.test.ts` lints a test file with a host config that names `zukhruf/tests` in `extends`, and with one that spreads `zukhruf.configs['tests']`. Each gives `tests/no-test-lifecycle-hooks`. The same file proves that the `zukhruf` plugin has none of the 18 rules. Each test failed before the change, with the name `zukhruf/no-test-lifecycle-hooks` or with the list of the 18.
- `src/overrides/overrides.test.ts` turns `tests/no-monkey-patch` off in a host block named `host/legacy` and in one named `tests/legacy`. Both are findings. Without the filter on plugins that have configs, the second is not found and the test fails.
- `src/composition/config-ownership.test.ts` proves that exactly one config turns on each rule of `tests`.
- The messages under Consequences are from a probe of the built package with ESLint 10.16.0 on 2026-12-23.
