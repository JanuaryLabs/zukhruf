# Lint fails on any warning, unless the project says that it still has some

Amended on 2026-12-23: every rule that the presets of `@zukhruf/eslint` set is an `error`, and only `no-of-suffix` and `no-static-method` stay at `warn` ([eslint ADR 0031](../../packages/eslint/docs/adr/0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)).

Status: Accepted 2026-12-22.

Decision-makers: Ezz, on 2026-12-22 ("you need to enable all the warn ESLint as errors for the new packages till we migrate all the other warnings to errors across the repo"). He ruled on 2026-12-17 that `@zukhruf/eslint` keeps these rules at `warn` in its base, because the base also lints other repositories.

Some rules of `@zukhruf/eslint` are warnings until each repository redesigned its findings, for example `no-of-suffix` ([eslint ADR 0018](../../packages/eslint/docs/adr/0018-no-of-suffix-is-a-warning-until-the-repos-redesign-their-findings.md)). A warning fails nothing. A project could set `max-warnings` to 0 on its lint target, and 10 did. A new package that forgot the setting collected warnings.

## Decision

1. `targetDefaults` of `nx.json` gives each lint target `max-warnings: 0`. A new project gets it with no setting of its own.
2. A project that still has warnings sets `max-warnings: -1`, which is no limit, in its `project.json`. The change that removes its last warning also removes the setting.
3. No new project gets the setting of item 2.

## Considered Options

- **`max-warnings: 0` in each new project.** It is the state before this record, and it depends on somebody's memory.
- **The rules at `error` in the base of `@zukhruf/eslint`.** It would fail the lint of each repository that extends the base.

## Consequences

- `git grep -l '"max-warnings": -1'` lists the projects that are left: 38 on 2026-12-22. When the list is empty, the rules can become errors.

## Confirmation

On 2026-12-22, a file with one warning in `packages/docker-lease` failed `nx run docker-lease:lint` with "ESLint found too many warnings (maximum: 0)", and `nx run-many -t lint` passed for every project.
