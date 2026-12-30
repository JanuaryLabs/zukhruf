# The presets take the strict community sets as errors, without the rules of an off list that only gets shorter

Tests changed on 2026-12-30 (#11984): two tests of `strict-rules.test.ts` stay: the list of the rules that are not errors, and the findings of `eval`, a `RegExp` from a literal and a useless flag, in a JavaScript file. The findings of the strict and node-test sets, and the preset that only warns, are deleted. `imports.test.ts` no longer holds a percent-encoded name, a path that goes on or a type argument, and it runs the other classes of the list only through `zukhruf/no-test-file-import`.

Superseded in part on 2026-12-25 (#3751, #7487, #10188) for the required peer. `eslint-plugin-regexp` is a dependency of the package, so `init` does not add it and `nx migrate` does not move it ([ADR 0036](./0036-the-lint-plugins-and-parsers-are-dependencies-and-the-host-owns-seven-peers.md)).

Amendment of 2026-12-25 (#10189), with the go of Ezz of that day (asked which definition of a test file our repos hold, he chose "A: by name"): `no-import-test-files` of `eslint-node-test` stays off, and `zukhruf/no-test-file-import` of `base` alone reports the import of a test file (see [Decision](#decision)).

Amended on 2026-12-24 (#9839): `no-unnecessary-type-parameters` of `typescript-eslint` left the off list and stays off. `zukhruf/no-unnecessary-type-parameters` is on in its place (see [Decision](#decision)).

Amended on 2026-12-24 (#9839): the off list is empty, so `OFF_LIST` and `src/off-list.ts` are gone, and each rule of the sets is on, except the rules that stay off. The text about the list below records how the rules came on. A new rule ships with its fixes, as before.

Status: Accepted 2026-12-24 (backlog #9839).

Decision-makers: Ezz, on the place and the severity, on 2026-12-24: "every rule in zkuhrf is strict and must be", and on the order, that the 69 rules that still have old findings get their fixes "now". The context-compiler session of 2026-12-24 on the rest, from the counts and probes below.

context-compiler added 185 checks to the presets by hand, in its own `eslint.config.mjs`: 50 rules of `typescript-eslint`, 60 of `eslint-plugin-regexp`, 73 of `eslint-node-test`, `no-eval` and `prefer-regex-literals`. They stop an agent from silencing the compiler with `any` and `!`, from reading a missing value as a false one, and from writing a test that checks nothing. No repo but context-compiler had them. They are true for every repo, so they belong here.

This workspace had 6,131 findings of them on the day of the decision. 6,131 fixes are too many for one commit, and step 5 of "Add a check" asks for the fixes in the commit that turns a rule on.

## Decision

`zukhruf/base` and `zukhruf/tests` take these sets, each rule as an error ([ADR 0031](./0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)):

- `base`, TypeScript files: `strictTypeChecked` of `typescript-eslint`, and `strict-void-return`, `strict-boolean-expressions`, `require-array-sort-compare`, `prefer-nullish-coalescing` and `prefer-optional-chain`, which that set leaves out.
- `base`, all source: `recommended` of `eslint-plugin-regexp`, with the six rules that it sets to `warn` raised to `error`, and `no-eval`.
- `tests`: `recommended` of `eslint-node-test`.

A decision that the package already made on a rule wins over the set. For example, `no-unused-vars` stays off and `no-floating-promises` keeps its options.

**A rule that still has a finding in this workspace is on the off list.** The list is `OFF_LIST` in `src/off-list.ts`, and it is the only one. It only gets shorter. A commit fixes every finding of a rule and deletes its line, and the rule is on, with the options that its config already gives it. No rule is added to the list: a new rule ships with its fixes.

**The configs leave a rule of the list out, and do not set it to `off`.** An `off` in `base` would also turn the rule off in a repo that turned it on in a block before `zukhruf/base`, as context-compiler does. `no-explicit-any` and `no-non-null-assertion` are the exception. `base` sets both to `off` before the strict set, as it did before this decision, because the TypeScript preset of Nx warns on them.

**Five rules of `eslint-node-test` stay off.**

- `require-assertion` reports a test that asserts through a helper or through `run()` of a RuleTester, and step 2 of "Add a check" tells the author of a rule to write that. The rule has no options.
- `no-skip-test` reports `{ skip: condition }`. A suite has no other form to skip its tests where Docker or an engine is missing.
- `prefer-test-context-assert` asks for `t.assert`, and the tests assert with `node:assert`.
- `prefer-context-mock` reports the shared `mock`, as `tests/no-global-test-mock` does, and it advises `t.mock`, which `tests/no-monkey-patch` refuses on a shared object.
- `no-import-test-files` has no options, and it counts as a test file each file of a folder named `test` and each file named `test`, `test-*`, `*-test` or `*_test`, as a bare `node --test` does. So it refused the harness `test/stack.ts` that a black-box test imports (README, "Black-box tests of a server"). For the presets a test file is `*.test.*` or `*.spec.*`, and `zukhruf/no-test-file-import` of `base` reports the import of one in every file. A host that takes `tests` without `base` gets no report of such an import. A wrapper that gives the other rule this meaning would report the same import a second time. Our rule takes over the forms that only the other rule read: a query, a fragment, a template literal in `import()`, and a cast such as `import('./a.test.ts' as string)`. It reads the path up to the first `?` or `#` and nothing after it. So it reports `./a.test.ts?raw` and `?url`, as the other rule did in a test file: Vite would give the text or the address, but Node runs the file, no file of zukhruf or of its consumers has such an import, and an exception would be a second parser of the query rules of a bundler. The forms that no rule reports now are listed, with their reasons, below the table in [Confirmation](#confirmation).

**Three rules of `typescript-eslint` stay off.**

- `require-await`: an async function with no `await` keeps a synchronous throw a rejection.
- `no-unsafe-enum-assignment` makes the lint of `packages/shell` about six times as long (see Confirmation), and it has no finding in zukhruf or elt. The compiler option `erasableSyntaxOnly`, which `init` of `@zukhruf/nx` sets, refuses an enum in our own code, so the rule could guard only an enum of a dependency.
- `no-unnecessary-type-parameters` has no options, and it also reports the type parameter of an abstract class that each subclass gives. That parameter is a contract: `Step<Subject>` in `@zukhruf/git-hooks`, and `BiomeStream<E>` and `KnowledgeStream<E>` in elt. `zukhruf/no-unnecessary-type-parameters` is the same rule without its check of classes, and `base` turns it on. In a function signature the rule finds casts in disguise, such as `parseBody<T>(response): T`. A test fails when the rule of `typescript-eslint` stops reporting such a class, because the rule of zukhruf then has no reason to exist.

**The other rules of `eslint-node-test` that share ground with a rule of `tests` stay on**, because each catches something that ours does not (see Confirmation).

## Considered Options

- **A preset that a repo opts in to, such as `@zukhruf/eslint/strict`.** Ezz rejected it on 2026-12-24: every rule of zukhruf is strict. A repo that does not opt in would not get the checks.
- **The rules at `warn` until their findings are gone.** ADR 0031 ended that: a warning fails nothing, so new findings come in while the old ones wait.
- **The bulk suppressions of ESLint.** `eslint-suppressions.json` holds the old findings, and a new one fails. ADR 0031 did not select it. It is a list of findings in one repo, and the preset needs a list of rules that each repo gets.
- **Fix everything first, then turn all rules on in one commit.** New findings come in while that work runs, and the 125 rules with no finding would wait for the 57 others.

## Consequences

- A repo that installs the release gets an error for each finding of the rules that are on. elt had 72 on the day of the decision, 70 of them auto-fixable, and context-compiler had 3. Read each automatic fix: `--fix` turns `x !== true` into `!x`, which lets a truthy value that is no boolean pass. In `packages/ssh` it would have accepted a key with a signature that ssh2 could not check.
- context-compiler can delete a rule from its own block when the rule leaves the list.
- `eslint-plugin-regexp` is a required peer of the package. `init` of `@zukhruf/nx` adds it, and `nx migrate` moves it in a repo that declares it.
- `node-test/no-import-test-files`, on until the amendment of #10189, also reported a file that is no test when its name ends in `-test`. Two files got other names for it: `fix-test-step.ts` in `@zukhruf/git-hooks`, and `no-playwright-runner.ts` here, whose rule is still `zukhruf/no-playwright-test`.
- Ten rules had five findings or fewer that `--fix` can fix. Their places are fixed with this decision, and they are not on the list.

## Confirmation

- `src/strict-rules.test.ts` runs the ESLint CLI. In a TypeScript test file, the rules of the sets that are not errors are exactly the rules named above. The other tests show a finding of each set, and that `no-explicit-any` and `no-non-null-assertion` are errors over a preset that only warns on them. Five of the seven tests failed before the change.
- `src/severity.test.ts` still finds only the two warnings of ADR 0031.
- **The counts.** Each rule of the sets ran over the 2,992 JavaScript and TypeScript files of the 75 projects, with the project service, on a1bf4abbf and the fixes of this decision. The 57 rules of the list have 5,474 findings, from 890 of `no-non-null-assertion` to 1 of `no-useless-constructor`. Each other rule has none, except the rules that stay off.
- **An auto-fix is not always safe.** For `no-unnecessary-boolean-literal-compare`, `--fix` would have changed `key.verify(…) === true` in the server of `@zukhruf/ssh` into `key.verify(…)`. ssh2 1.17.0 gives back an `Error` when the check itself fails, and an `Error` is truthy, so that server would accept the key. The types of ssh2 do not say so. The value is `unknown` there now.
- **The shared ground, probed** with `eslint-node-test` 1.0.1 on snippets, each run against both rules:

| Rule of `eslint-node-test`                                                        | Rule of zukhruf                                       | What only the first one reports                                                      |
| --------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `no-process-env-mutation`                                                         | `tests/no-process-env-write`, `tests/no-monkey-patch` | `process.env.A++`, `Reflect.set(process.env, …)`, an alias (`const e = process.env`) |
| `no-process-chdir-in-test`                                                        | `tests/no-monkey-patch`                               | `chdir('/')` imported from `node:process`                                            |
| `no-import-test-files`                                                            | `zukhruf/no-test-file-import`                         | Off by the amendment of #10189: the forms that no rule reports are below the table   |
| `hooks-order`, `no-duplicate-hooks`, `prefer-hooks-on-top`, `no-test-inside-hook` | `tests/no-test-lifecycle-hooks`                       | the hooks of a test body that is a function declaration, `test('x', body)`           |
| `no-misused-context-hook`                                                         | `tests/no-test-lifecycle-hooks`                       | `getTestContext().beforeEach(…)`                                                     |

Since the amendment of #10189, no rule of the presets reports these forms. One of the two rules reported each of them in a file that imports `node:test`. The list is the output of a run of 4,900 forms on the presets of before and after, and `src/imports/imports.test.ts` holds a form of each class.

- A file in a folder named `test`, and a file named `test`, `test-*`, `*-test` or `*_test`: the presets do not count it as a test file, and a harness has such a path. For a test in a folder named `test`, that is each relative import of a file beside it.
- A query or a fragment that names a test file when the path does not, such as `./stack.ts?from=a.test.ts`, `./stack.ts#a.test.ts` or `./a?b/c.test.ts`: the import loads the file of the path. Our own rule reported these.
- A percent-encoded name, such as `./a%2etest.ts`: no import in our repos is written so.
- A name in upper case, such as `./A.TEST.ts`, on macOS and Windows, where the other rule ignores the case: the configs select a test file by its name in lower case, so `./A.TEST.ts` is no test file for any rule.
- A path that goes on after the name of the file, such as `./a.test.ts/` or `./a.test.ts/.`: Node does not load it.
- A type argument on the string, `import('./a.test.ts'<string>)`: a string takes none, so the type check refuses it.
- A test file as a later argument, `require(x, './a.test.ts')`: `require` loads the first one. Our own rule reported it.

- **The time of `no-unsafe-enum-assignment`.** Five runs of `eslint .` in `packages/shell`, in turn, on a loaded Mac: 24 to 29 s with it, 3.9 to 5.8 s with only this rule off, and 3.6 to 5.2 s with the rules of before. Thus the time is the rule's own, and not the first call of the type checker. One file, `src/shell-line.test.ts`, takes most of it.
