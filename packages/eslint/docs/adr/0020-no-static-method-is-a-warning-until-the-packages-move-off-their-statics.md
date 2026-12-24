# no-static-method is a warning until the packages move off their statics

Amended on 2026-12-24 (#9053): the message for an async static no longer advises an exported factory function. It now says to hang the act on the object that owns the resource (an instance method of that owner, or a constructor that does the work). This replaces the replacement in point 1 of the decision, and the sentence below that gives the work that opens a resource to a factory function of the module. Ezz rejected that shape on 2026-12-17 as "floating functions that is essentially the static class". For a store, [root ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md) decides: a class whose constructor takes the database.

Status: Accepted 2026-12-11 (backlog #6278).

Decision-makers: Ezz, on the rule and on what it allows. On 2026-12-11 he said "I hate static methods man", about the static factories of `@zukhruf/evals/ranking` (`Qrels.fromTrec`, `TestCollection.read`). Then he said "some static methods are fine to have, right? ... I was thinking factory, like to have exported factory functions with very clear, well-defined purpose". He accepted the allow list below with "let subagent build the rule and make sure it tests against all number of possibilities". The zukhruf session of 2026-12-11 that built the rule decided the cases that the ruling did not name. They are in [Decision](#decision).

Ezz rejected static methods four times before there was a rule: on 2026-11-27 (`@zukhruf/process`, which became `new Command(...).run()`), on 2026-11-28 (`Server.listen` and `Proxy.to` in the #6078 paper), on 2026-12-10 (`SpilledSnapshot.of`) and on 2026-12-11. A memory did not stop the next draft. A rule does.

Node 26.14 shows where a static method fits. A pure conversion or a ready-made value is a static: `Array.from`, `URL.parse`, `Temporal.PlainDate.from`, `Buffer.from`, `AbortSignal.timeout`, `Promise.withResolvers`. The work that opens a resource is a factory function of the module: `fs.promises.open`, `net.createServer`, `crypto.createHash`.

## Decision

`zukhruf/no-static-method` is a typed rule under its own key in `base`, at `warn`, for all TypeScript files, tests included. It is an allow list. It allows one static method: a synchronous `from` or `parse` whose return type is its own class. Each other static method, and each static field whose value is an arrow function or a function expression, is reported with the first kind that matches:

1. **Async static.** The method is `async` (an async generator too), or its return type, from the type checker, is a Promise or another thenable (`PromiseLike`). The replacement is an exported factory function that gives the opened object, with a name for its act, such as `openPostgresStore(options)`, as `fs.promises.open(path)` gives a `FileHandle`.
2. **Format picked by name.** The name is `from` or `parse` and then a new word, such as `fromTrec`, `fromBeir` or `parseJson`. The replacement is an object for each format (a Strategy) with the instance methods `parse` and `stringify`, the pair that `JSON` has ([evals ranking ADR 0013](../../../evals/docs/adr/ranking/0013-a-layout-reads-and-writes-a-test-collection-and-a-format-parses-and-stringifies-one-file.md)).
3. **Static helper.** Any other name (`of`, `create`, `open`, `segment`, `render`, `start`), and each getter, setter or generator. The replacement is a method of the object that owns the data, or a module function.
4. **Not its own value.** A `from` or `parse` whose return type is not its own class. A conversion gives its own class.

The rule does not check a static field whose value is not a function (a constant such as `static readonly answer = 'null'`), a static block, a member whose key is a well-known symbol (`static [Symbol.hasInstance]`), an overload signature (the implementation is reported once), a `declare` field, or a `.d.ts` file. It has no options: the allow list is the ruling.

The session decided these cases:

- **Own class.** The return type is the instance type of the class, with any type arguments (`Box<T>`), or that type and `undefined`. A return type of only `undefined` is reported.
- **`| null` passes as `| undefined` does.** The ruling names `URL.parse` as the model of an allowed conversion, and `URL.parse` of Node 26.14 gives `null` for a bad input (probed: `URL.parse('nope')` is `null`); the spec's words "own class | undefined" misread it. The main session corrected the spec to its precedent on 2026-12-11, so `FencingToken.parse(text): FencingToken | null` of `@zukhruf/fencing` passes.
- **A subclass, `typeof` the class, `any` and `unknown` are reported.** A subclass is a different class. `typeof` the class is the constructor, not an instance. An `any` return type, such as the inferred type of `JSON.parse(text)`, does not show that the method gives its own class.
- **"A new word" is a character that is not a lower-case letter after `from` or `parse`.** `fromTrec`, `from_csv` and `from2` pick a format. `fromage` and `parser` are static helpers, because their name is not `from` or `parse`.
- **A thenable in a union counts.** `Mixed | Promise<Mixed>` is an async static, because a caller can get a Promise. This is how `isThenableType` of ts-api-utils reads a union.
- **A getter or a setter named `from` or `parse` is a static helper.** A conversion takes the value to convert, and an accessor cannot take an argument.
- **A computed key.** A string literal key is its name (`static ['parse']` is `parse`). Another computed key that is not a well-known symbol is a static helper, because its name cannot be `from` or `parse`.
- **TypeScript files, not all source files.** The rule reads types, and `base` gives the project service only to TypeScript files (`zukhruf/base/typed`). On a JavaScript file a typed rule stops with "requires type information". Thus the block `zukhruf/base/static-method` uses `TYPESCRIPT`, not `SOURCE`.

## Considered Options

- **Report every static method.** Ezz ruled this first ("constants only"), then reopened it. Node's own `Array.from` and `URL.parse` are the correct shape for a pure conversion, and a module function for each of them adds a name and no safety. This option was not selected.
- **A deny list of names (`of`, `open`, `create`, `read`).** A rename escapes it: `static trec(text): Qrels` is not on the list. With the allow list, a rename fails closed, and `trec` is a static helper. This option was not selected.
- **A check of names only, without types.** It misses a synchronous method that returns a Promise, such as `static start(): Promise<Store>`, and a `from` that returns another type. This option was not selected.
- **`no-restricted-syntax` with selectors.** A preset or an override replaces the array of that rule (`src/authoring/selector-rule.ts:19-21`), so a repo can erase the check without seeing it ([ADR 0001](./0001-one-key-per-check.md)). It also cannot read types. This option was not selected.
- **`error` in `base` now.** On 2026-12-11 the rule reported 412 sites in 29 packages of zukhruf. Each fix changes the API of a package. Ezz chose to ship at `warn` first, as `zukhruf/no-of-suffix` did ([ADR 0018](./0018-no-of-suffix-is-a-warning-until-the-repos-redesign-their-findings.md)). This option was not selected.

## Consequences

- Each repo that extends `zukhruf/base` shows the warnings when it installs the release. No lint fails.
- Each package gets one backlog item, from the output of this rule, not from a grep. `@zukhruf/evals/ranking` and the fs paper move first.
- `base` sets the rule to `error` when the packages have no findings. Ezz ruled on 2026-12-11 that the sweep waits ("no sweep now. keep them filed"): the 29 items #7931-#7959 stay filed, and each message ends "This rule is a warning now, and it becomes an error soon.", so a reader of a warning knows it will fail lint.
- A static field whose value is a function that the code wraps (`(... ) as Fn`, `satisfies`, or the result of a call such as `memoize(fn)`) is not checked. The rule reads the syntax of the value, as the ruling says (an arrow function or a function expression).
- The rule cannot prove that a synchronous `from` is pure. A `from` that reads a file with `readFileSync` and returns its own class passes.

## Confirmation

- `src/class-shape/no-static-method.test.ts` lints fixture files through `zukhruf/base`. Each test asserts the exact set of reported lines and that each message is of one kind. The tests cover each modifier, a class declaration and a class expression, an abstract class, exported and not exported classes, async methods, generators, Promise and PromiseLike return types (declared and inferred), each name of the ruling, each return type of a `from` or `parse`, each kind of static field, the members that are not checked, overloads, a `.d.ts` file, and the shapes of the repo (`Qrels.fromBeir`, `TestCollection.read`, `RatioOfSums.of`, `PostgresStore.open`, `JsonValue.from`, `Caller.parse`, `static readonly answer`). The seven tests passed on 2026-12-11.
- On 2026-12-11, `mutate.mjs` of the `write-test` skill broke the rule in memory in 18 ways, one for each claim. The tests caught all 18.
