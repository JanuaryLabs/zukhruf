# Every rule ships as an error, and two stay warnings until zukhruf has no finding of theirs

Tests changed on 2026-12-30 (#11984): `config.test.ts` no longer reads the severity of the three rules with the ESLint CLI. `src/severity.test.ts` holds that no shipped config sets one of them to `warn`. `src/strict-rules.test.ts` holds that `node-test/require-throws-expectation` is an error.

Amended on 2026-12-25 (#9828) for "A rule that a later config turns off stays off": `react-hooks/refs`, `react-hooks/globals` and `react-hooks/immutability` are on, as errors. `disable-conflict-eslint-plugin-react-hooks` of `@eslint-react/eslint-plugin` turns them off, because that plugin has a copy of each. But it marks its copies experimental, and its recommended and strict configs do not turn them on, so no rule reported a ref read in render, a global assigned in render or a changed prop. The `recommended` config of `eslint-plugin-react-hooks` has the three as errors. Each other rule of the conflict config stays off, because its copy is on. `src/react.test.ts` proves that each check that both plugins have is on in exactly one of them. On 2026-12-25 the three rules had 8 findings in the nine repos below: 4 in deepagents, 3 in text2sql and 1 in meddit.

Status: Accepted 2026-12-23.

Decision-makers: Ezz, on the severity ("make zukhruf eslint should be all errors") and on the order ("do the low hanging fruits"), both on 2026-12-23.

On 2026-12-23 the package's own presets set nine rules to `warn`. The community configs that `@zukhruf/eslint/react` extends left 39 more at `warn`: they set 41, and a later config of the preset turns two of them off. A warning fails nothing, so new findings came in while the old ones waited for their repo.

On 2026-11-25 Ezz ruled that a guard ships as `error` also when other repos break it, and that each repo fixes its places at its next update. On 2026-12-10 he said "keep it as warning now" of `no-of-suffix` ([ADR 0018](./0018-no-of-suffix-is-a-warning-until-the-repos-redesign-their-findings.md)), and the other eight rules also shipped as warnings. This decision goes back to the rule of 2026-11-25 for seven of them.

The findings were counted on 2026-12-23, over the tracked source files of each repo, with only the nine rules on:

| Repo           | Findings of the seven rules |
| -------------- | --------------------------: |
| zukhruf        |                           0 |
| deepagents     |                         279 |
| elt            |                         113 |
| agent-plugin   |                          64 |
| text2sql       |                          52 |
| semantic-layer |                          14 |
| sdk-it         |                          13 |
| meddit         |                           6 |
| agent-backlog  |                           3 |
| capricious     |                           2 |
| offers-evals   |                           2 |
| ladder         |                           1 |
| All            |                         549 |

The two other rules have 530 findings in zukhruf, 314 of `zukhruf/no-of-suffix` and 216 of `zukhruf/no-static-method`, and 1,378 in all repos.

The 39 community rules were counted on the same day in the nine repos that use the React preset. zukhruf does not lint with that preset.

| Repo           | Findings of the 39 community rules |
| -------------- | ---------------------------------: |
| text2sql       |                                164 |
| deepagents     |                                 24 |
| meddit         |                                  5 |
| semantic-layer |                                  0 |
| elt            |                                  0 |
| sdk-it         |                                  0 |
| factory        |                                  0 |
| theagentlab    |                                  0 |
| april          |                                  0 |
| All            |                                193 |

## Decision

Each rule that a preset of the package sets is an `error`. Two rules stay at `warn` until zukhruf has no finding of theirs: `zukhruf/no-of-suffix` and `zukhruf/no-static-method`.

These seven rules change from `warn` to `error`:

- `import-x/extensions` in TypeScript files ([ADR 0024](./0024-import-x-extensions-in-typescript-names-the-ts-file-a-warning-until-the-repos-name-it.md)).
- `zukhruf/no-mssql` and `zukhruf/no-tedious` ([ADR 0019](./0019-no-mssql-and-no-tedious-are-warnings-until-the-hosts-move-onto-zukhruf-sql.md)).
- `zukhruf/no-untagged-dataset` ([ADR 0025](./0025-no-untagged-dataset-is-a-warning-until-the-dataset-repos-tag-their-datasets.md)).
- `tests/no-current-date` ([ADR 0027](./0027-no-current-date-is-a-warning-until-the-repos-write-their-dates-as-constants.md)).
- `node-test/require-throws-expectation` ([ADR 0029](./0029-an-assertion-on-an-error-names-the-error-with-a-rule-of-eslint-node-test-a-warning-until-the-repos-name-theirs.md)).
- `tests/no-sleep` ([ADR 0030](./0030-a-test-does-not-wait-a-fixed-real-time-a-warning-until-the-repos-wait-on-events-and-clocks.md)).

A new rule ships as an `error`.

The decision also covers the community configs that `@zukhruf/eslint/react` extends. The preset raises each rule that they set to `warn` to `error`, and keeps its options. A rule that a later config turns off stays off.

## Considered Options

- **All nine at once, with ESLint's bulk suppressions.** `eslint-suppressions.json` is a committed list of the old findings that only gets shorter. A probe with ESLint 10.16 showed that a new finding fails, that a listed one passes, and that a fixed one must leave the list. This option was not selected.
- **All nine at once with no list, after the 530 findings of zukhruf are fixed.** The seven rules that zukhruf already follows would wait for the two that it does not. This option was not selected.
- **Seven now, and two later.** Ezz selected this option.

## Consequences

- The lint of a repo with findings of the seven rules fails when it installs the release. The repo fixes its findings in that update.
- The lint of a repo with findings of the 39 community rules fails in the same way: text2sql, deepagents and meddit have some.
- semantic-layer can delete the block in `packages/widgets/eslint.config.mjs` that raises the warnings of the React preset to errors, because the preset does it.
- The entries in zukhruf's `eslint.config.mjs` that set `tests/no-current-date`, `tests/no-sleep` and `node-test/require-throws-expectation` to `error` are gone, because the preset does it.
- A project of zukhruf that still has findings of the two other rules keeps `max-warnings: -1` ([root ADR 0017](../../../../docs/adr/0017-lint-fails-on-any-warning-unless-the-project-says-that-it-still-has-some.md)).

## Confirmation

- `src/severity.test.ts` reads each config that the package ships, also the community configs of `@zukhruf/eslint/react`, with no exception. The set of rules at `warn` is exactly `zukhruf/no-of-suffix` and `zukhruf/no-static-method`.
- `src/test-files/config.test.ts` proves with the ESLint CLI that the `tests` config gives its three rules of this decision as errors.
