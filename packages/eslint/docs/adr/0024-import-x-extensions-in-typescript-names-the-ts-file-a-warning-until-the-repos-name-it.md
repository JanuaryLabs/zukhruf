# import-x/extensions in TypeScript names the .ts file, a warning until the repos name it

Tests changed on 2026-12-30 (#11984): the test that reads the two reports of `./a.js` and `./b.js` and the severity is deleted. The test of `--fix` still rewrites both imports, and the other three tests stay.

Superseded in part on 2026-12-23 for the severity. The TypeScript block of `import-x/extensions` is an error in `base`, also for a repo that does not name the `.ts` file yet ([ADR 0031](./0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)).

Status: Accepted 2026-12-18 (backlog #9314).

Decision-makers: Ezz, on the scope and the severity (2026-12-18: put it in `base`, as a warning first, then make it an error). The zukhruf session of 2026-12-18 that built the entry, on its options.

Node.js runs a TypeScript file by its own name, and since TypeScript 5.7 `tsc` rewrites a relative `./x.ts` to `./x.js` when it emits per-file JavaScript (`rewriteRelativeImportExtensions`). A relative import that names the `.ts` file is then the same path in source, at run time and in the emitted output. Until now `base` accepted both `./x.js` and `./x.ts`, so a repo held both forms. sdk-it moved to `.ts` only in cccf0af8 (2026-12-18): its root `eslint.config.mjs` runs `import-x/extensions` with `js: 'never'`, `ts: 'always'` and a node resolver, and `eslint --fix` rewrote 76 files.

On 2026-12-18, of the 22 repos under `~/Desktop` that use `@zukhruf/eslint`, 17 named only the `.ts` file in their relative imports in `.ts` and `.tsx` files (`git grep`). These did not:

| Repo                   | Relative `.js` specifiers |
| ---------------------- | ------------------------: |
| Projects/theagentlab   |                       277 |
| experiments/mteb       |                        72 |
| experiments/blackboard |                        55 |
| January/agent-plugin   |                         4 |
| January/agent-backlog  |                         1 |

## Decision

`base` has two blocks for `import-x/extensions`. Both skip `.cjs` and `.cts` files.

- `zukhruf/base/import-extensions` covers JavaScript files, at `error`, as before: a relative import names its extension, and a `#` subpath import is skipped.
- `zukhruf/base/import-extensions-typescript` covers TypeScript files, at `warn`. It runs `import-x/extensions` with `'ignorePackages'`, `pattern: { js: 'never', ts: 'always', tsx: 'always' }`, `fix: true` and `checkTypeImports: true`. Its `pathGroupOverrides` ignore `#*`, `#*/**`, `@*/**` and `[!.]*/**`, so a `#` subpath import and a package subpath such as `@scope/pkg/sub.js`, which names a file of the package's dist, keep their form. A last entry, `{.,..}{,/..}{,/..}{,/..}{,/..}{,/..}/**/dist/**`, ignores a relative path into a `dist` folder (`../dist/index.js`, `../../dist/x.js`, `./dist/y.js`), which names built JavaScript, as a type test of the published output imports it; it does not match `./distance.js` or `./dist-utils.js`. minimatch's `**` never matches a `..` segment (probe 2026-12-18), so the pattern spells up to six of them. The block sets `import-x/resolver-next` to `createNodeResolver({ extensions: ['.ts', '.tsx', '.js', '.mjs', '.json'], extensionAlias: { '.js': ['.ts', '.tsx', '.js'] } })`. Without a resolver the rule cannot tell which file `./x` names, so `js: 'never'` would strip `./x.js` to `./x` and add no extension. With the resolver, `./x.js` resolves to `x.ts`, and `--fix` writes `./x.ts` in two passes: first `./x`, then `./x.ts`.

`base` sets the TypeScript block to `error` when the repos in the table name the `.ts` file.

## Considered Options

- **`error` in `base` now.** The lint of the five repos in the table fails on their next update of `@zukhruf/eslint`. This option was not selected.
- **A repo rule in each repo, as sdk-it has.** Each repo would keep a copy of the same options and resolver, and a new repo would start without it. This option was not selected.
- **One block for all source files.** A JavaScript file cannot import a `.ts` file once it is built, and `js: 'never'` would strip each `./x.js` in it. This option was not selected.
- **A zukhruf rule that wraps `import-x/extensions` and appends "This rule is a warning now, and it becomes an error soon." to its message, as the messages of `no-static-method` end.** `import-x/extensions` takes no message option, and a wrapper would change the `RuleContext` that the rule reports through. This option was not selected: the stage is in the severity, this ADR and the README row.

## Consequences

- Each repo that extends `zukhruf/base` shows a warning at each relative `./x.js` in a TypeScript file when it installs the release. No lint fails.
- An extensionless relative import in a TypeScript file drops from an error to a warning during the stage, because one rule key has one severity. `tsc` under `module: nodenext` still refuses it (TS2835).
- A TypeScript file that imports a real `.js` file, with no `.ts` file beside it, is reported, and `--fix` rewrites `./x.js` to the extensionless `./x`, which fails at run time. The rule cannot tell `./x.js` that resolves to `x.ts` from a real `x.js`. A real `.js` file in a `dist` folder is skipped (see Decision): in zukhruf, the 4 imports of `packages/retrieval/type-tests/published-types.ts` (`../dist/index.js` and three more) type-check the built output. A block in a host config that turned the rule off for them would be a finding of the check of [ADR 0021](./0021-a-host-config-cannot-weaken-a-preset-rule.md), so the scope is in `base`. No other such import is known today.
- A repo that emits per-file JavaScript with `tsc`, or with esbuild with `bundle: false`, needs `rewriteRelativeImportExtensions` (with `allowImportingTsExtensions`) in its build tsconfig, or its dist imports `.ts` files: esbuild never rewrites the path (esbuild #2435). sdk-it's `spec`, `core` and `content-mapper` moved from esbuild to `tsc` for this in cccf0af8.

## Confirmation

- `src/base/relative-import-extensions.test.ts` lints fixture files through `zukhruf/base`. It proves that `./a.js` and a type import of `./b.js` warn at severity 1, that `--fix` writes `./a.ts` and `./b.ts`, that an extensionless `./a` is reported as `Missing file extension "ts"`, that `./a.ts`, a package, a package subpath, `@scope/pkg/sub.js` and a `#` subpath import pass, and that three relative paths into a `dist` folder pass while `./distance.js` and `./dist-utils.js` warn. The five tests passed on 2026-12-18.
