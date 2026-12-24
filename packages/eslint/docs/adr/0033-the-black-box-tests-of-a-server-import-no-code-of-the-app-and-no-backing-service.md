# The black-box tests of a server import no code of the app and no backing service, where a host puts the config

Status: Accepted 2026-12-24.

Decision-makers: Ezz, on the two rules, on 2026-12-24. The zukhruf session of 2026-12-24 on the rest: a config that applies by place, the namespace, and the way the harness is found.

A black-box test uses an app only from outside, through a harness that runs the real image of the app. Such a test still holds when the code inside the app changes. Two imports break this, and each looks harmless in a review:

- **Code of the app.** The test then calls a function or reads a constant that no client of the app can reach.
- **A backing service.** The test then writes rows or reads them past the app. "Backing service" is the term of [The Twelve-Factor App](https://12factor.net/backing-services): a service that the app uses over the network, such as its database.

`@zukhruf/compose-stack` gives a test no way into a service ([its ADR 0002](../../../compose-stack/docs/adr/0002-a-started-stack-gives-no-way-into-a-service.md)). That ADR says that the package cannot stop a test that connects to the engine itself, and that a lint rule can.

## Decision

The config `zukhruf/black-box-tests` turns on two rules, and it applies by place ([ADR 0021](./0021-a-host-config-cannot-weaken-a-preset-rule.md), step 5). A host puts it on the test files of a server whose tests run against a harness.

1. **`tests/no-app-code-import`** reports a relative import whose path does not go through a folder named `testing`.
2. **`tests/no-backing-service-import`** reports an import of a database driver, a Docker client, or a fixture that gives a database or a container.

**The harness is each file in a folder named `testing`.** The rules find it from the path of the linted file ([ADR 0002](./0002-scope-from-the-linted-file.md)), so they report nothing there, whatever globs a host gives.

**The rules are in the namespace `tests`.** [ADR 0028](./0028-the-rules-of-test-code-are-the-namespace-tests-that-zukhruf-tests-registers.md) puts each new rule on test files there. `zukhruf/tests` turned on each rule of that plugin. Now the plugin joins two sets: `everyTestRules`, which `zukhruf/tests` turns on, and `blackBoxTestRules`, which only `zukhruf/black-box-tests` turns on. Each config registers the same plugin object, so a host can extend both.

## Considered Options

- **The two rules in `zukhruf/tests`, everywhere.** The measurement below decides against it: most test files of the apps import the code of their app, and the test of a web component must import its component. The next upgrade of the package would stop the lint of each repo.
- **The names under `zukhruf/`.** The set in `zukhruf/tests` then needs no change. But the rules read only test files, so ADR 0028 puts them under `tests/`.
- **A plugin and a namespace of their own.** Two namespaces then hold rules on test code, and nothing in a name tells which one to look in.
- **An `ignores` entry for the harness in the config.** A host block that sets one of the rules again does not have that entry, and the rule then reports the harness.

## Consequences

- No repo gets a finding until it puts the config on a place.
- No rule sees a harness that returns a database handle. The test then reaches the database with no import of its own. A review of the harness must find it.
- No rule sees a test that asks the wrong question, such as one that asserts on an internal detail that the app happens to publish.
- `no-app-code-import` reads relative paths only. It does not see app code behind a package name, a package of the same workspace, or a `#` subpath.
- `no-backing-service-import` knows the packages of its list. A new driver needs an entry.

## Confirmation

- The session counted the test files of the apps in Ezz's repos on 2026-12-24: 286 of 353 import the code of their app. Among the repos that use this package: text2sql 97, theagentlab 40, factory 19, elt 6 and meddit 5.
- `src/black-box-tests/no-app-code-import.test.ts` and `no-backing-service-import.test.ts` lint files with the exported config: each form of import, each package of the list, and the imports that pass.
- `src/black-box-tests/config.test.ts` puts the config on `apps/server/**/*.ts`. The test of the server gets both findings. Its source, its harness, a test of the harness and the test of another app get none. `zukhruf/tests` alone reports neither rule.
- 8 mutants of the built files each failed a test: the harness check, the dynamic import, the `..` out of `testing`, the whole folder name, the subpaths, the whole package name, an entry of the list, and `zukhruf/tests` with every rule of the plugin.
