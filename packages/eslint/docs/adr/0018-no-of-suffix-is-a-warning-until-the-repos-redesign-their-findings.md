# no-of-suffix is a warning until the repos redesign their findings

Status: Accepted 2026-12-10 (backlog #7718, #6391).

Decision-makers: Ezz, on the severity and on what the message asks (2026-12-10: "keep it as warning now", and the message must tell the reader to find the related functions, to consult the refactor skill, and to redesign them as objects with the design pattern that fits). The zukhruf session of 2026-12-10 that built the rule, from the measurements below, on what the rule reports.

On 2026-11-28 Ezz forbade a function name of the form `<noun>Of` (deepagents #6384: "the `<function_name>Of` pattern is forbidden. don't use it."). He said it again on 2026-12-07 ("no static methods, no functions with an Of suffix"), and again on 2026-12-09, when `outputOf` of `@zukhruf/batch` passed review because the rule was only in a memory (#7718). A name such as `signalOf(state)` tells the data that the function reads, not what the function does. Usually the function is behaviour outside the type that owns that data. Fowler's _Refactoring_ (2nd edition, chapter 3) calls this Feature Envy, and its fix is Move Function (chapter 8), not a new name.

On 2026-12-10 the rule reported these names, without type information and with generated folders ignored:

| Repo           | Findings | In source | In tests |
| -------------- | -------: | --------: | -------: |
| zukhruf        |      369 |       245 |      124 |
| agent-plugin   |      131 |       125 |        6 |
| elt            |      113 |        57 |       56 |
| deepagents     |       85 |        47 |       38 |
| meddit         |       74 |        51 |       23 |
| text2sql       |       58 |        51 |        7 |
| sdk-it         |       49 |        26 |       23 |
| offers-evals   |       32 |        21 |       11 |
| agent-backlog  |       18 |        14 |        4 |
| retrieval-eval |       12 |        12 |        0 |
| serverize      |        1 |         1 |        0 |
| thing          |        1 |         1 |        0 |

## Decision

`zukhruf/no-of-suffix` is a check under its own key in `base`, at `warn`, for all source files, tests included. It reports the declaration that chooses a function name that ends in `Of` after a lower-case letter or a digit: a function declaration, a `const` set to a function, a class method, a class field set to a function, and a method or a function-typed property of an interface or a type. Its message asks for a redesign, not a rename: find the functions related to the reported one, then use the `refactor` skill to redesign them as objects, with the behaviour in the class that owns the data and the design pattern that fits.

The rule does not report a name that a contract fixes: a member with `override`, the `valueOf` and `isPrototypeOf` of a class, a member of an object literal, an overload signature and a `declare function`. It does not report a name whose last word before `Of` is `all`, `any`, `one` or `as`.

## Considered Options

- **`@typescript-eslint/naming-convention` with a `custom` regex.** It has selectors for functions, methods and variables that hold a function (the last needs type information). But its message is fixed ("must not match the RegExp"), so it cannot ask for the redesign. It is also one rule key with one list of options, so a repo that sets its own naming options replaces this entry ([ADR 0001](./0001-one-key-per-check.md)). This option was not selected.
- **`error` in `base` now.** The lint of each repo in the table fails until each name is redesigned, and each redesign is a change to the design of a package, not a rename. Ezz chose `warn` for now. This option was not selected.
- **`off` in `base`, as `no-captured-assignment` is ([ADR 0007](./0007-no-captured-assignment-is-off-until-the-repos-are-clean.md)).** Then no reader and no agent sees a finding, and a new name such as `outputOf` passes review again, as it did on 2026-12-09. This option was not selected.
- **Source files only.** 124 of the 369 findings of zukhruf are in tests. Ezz's rule has no exception for tests, and a test helper such as `rowsOf(result)` has the same form. This option was not selected.
- **No report of the names of the JavaScript standard library, such as `indexOf`.** In zukhruf each `indexOf` is a function that the package chose, such as `indexOf(table)` in the keyword indexes of `@zukhruf/retrieval`, not an implementation of `Array.prototype.indexOf`. This option was not selected. Only `valueOf` and `isPrototypeOf` of a class pass, because each class gets them from `Object.prototype`.
- **A report of each object-literal member too.** The type that the object fills gives the name. In zukhruf, the three `holderOf` members of the mutex test subjects fill the `holderOf` of the `Reconnecting` interface, which the rule reports. A report on each member repeats one decision. This option was not selected.
- **A report of `allOf`, `anyOf`, `oneOf` and `readAsOf`.** The word before `Of` is a quantifier or a preposition, not a noun, so the message is false for these names. They repeat the JSON Schema keywords (the schema visitors of sdk-it) and the SQL:2011 `AS OF` read (`readAsOf`, `selectAsOf` and `currentAsOf` of the elt destinations). This option was not selected. An adjective or a participle that stands for a noun, such as `expectedOf` or `rankedOf` ("the expected value of"), is reported.

## Consequences

- Each repo that extends `zukhruf/base` shows the warnings when it installs the release. No repo in the table passes `--max-warnings` to ESLint (agent-plugin only names the option in an argument parser), so no lint fails.
- `base` sets the rule to `error` when the repos have no findings.
- The rule does not read the types, so it cannot tell an object-literal member that fills a declared type from one that no type names. Thus a member of an untyped object is not reported, such as the `reasonOf` field of the case rows in `packages/sqlite/queue/src/thread/sqlite-job-queue-thread.test.ts`. On 2026-12-10 zukhruf had 19 object-literal members whose names end in `Of`: 17 filled a declared type that the rule reports, and 2 were not typed, the `reasonOf` field of two case rows.
- For the same reason, a class method that implements an interface of a third-party package is reported when the name of the member ends in `Of`.

## Confirmation

- `src/naming/no-of-suffix.test.ts` lints fixture files through `zukhruf/base`. It proves the reported declarations, the names that a contract fixes, and the names that pass. The three tests passed on 2026-12-10.
- The table comes from a script that lints each repo with only this rule, without type information, and ignores `node_modules`, build output, `.d.ts` files and generated folders (`.test-workspaces`, `.terraform`).
