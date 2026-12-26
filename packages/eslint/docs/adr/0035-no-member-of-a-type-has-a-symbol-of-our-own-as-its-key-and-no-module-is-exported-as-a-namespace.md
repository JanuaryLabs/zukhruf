# No member of a type has a symbol of our own as its key, and no module is exported as a namespace

Status: Accepted 2026-12-25 (backlog #10138).

Decision-makers: Ezz, on the two rules ("Yes, the full design", 2026-12-25, to the design that closes each entry of a package). The session that built the rules decided what each one reports, below.

A consumer can use a public type only when TypeScript can write it into the consumer's own `.d.ts`. API Extractor's `ae-forgotten-export` finds a type that an entry uses and does not export. Two shapes pass it, and both break a consumer:

- **A key that is a unique symbol of ours.** A spread, a mapped copy or a `keyof` makes TypeScript write the key out. With a hidden symbol the consumer's build fails (TS4023, TS2527). With an exported symbol it can pass and write a `.d.ts` that does not compile (TS2464), which `skipLibCheck` hides. API Extractor skips symbols on purpose (7.61.0, `ValidationEnhancer.js`, lines 214 to 217).
- **A type that is public only as `Namespace.Type`.** A consumer that does not import the namespace gets TS2883. API Extractor counts the type as exported.

## Decision

Two rules in `base`, at `error`, for TypeScript files that are not tests, `src/testing` or fixtures: `zukhruf/no-own-symbol-key` and `zukhruf/no-namespace-export`. They are in `base` because each repo that publishes types can break a consumer in this way, as with the import extensions that `base` checks.

- **A symbol is allowed as a key when TypeScript's lib or an `@types` package declares it.** `Symbol.asyncDispose` and the `util.inspect.custom` of Node are such symbols: the platform reads the member by that key, so no other key works. The rule reads the type of the key, so a renamed or a namespace import of a symbol changes nothing.
- **A symbol of another npm package is reported too.** The consumer cannot write it either: a spread of a value of Effect 3 or of a branded value of Zod fails with TS4023.
- **Each member of a class, an interface and an object type is checked, except a `private` member of a class.** A spread, a mapped copy and a `keyof` leave a `private` member out, so it does not reach a consumer. A `protected` member is checked: a class expression that extends the class makes TypeScript write its key (TS4023). A type that is not exported is checked too, because it reaches a consumer when TypeScript writes it out.
- **The key of an object literal is not checked.** It is a value, and a value can hold a mark that its type does not state: `primitive()` of `@zukhruf/diagram` does so.
- **A module exported as a namespace is reported in each of its spellings, for types and for values.** These are `export * as Name from`, and `import * as Name` with `export { Name }`, `export type { Name }`, `export { Name as Other }` or `export default Name`. For a namespace of the package's own modules, each one gives a consumer TS2883, and API Extractor reports none. `export * from` passes, because it exports each type by its own name. A namespace import that the file only uses passes too.

## Considered Options

- **`es-x/no-export-ns-from` of `eslint-plugin-es-x` 10.1.0 for the namespace.** It reports `export * as Name`, `export type * as Name` and `export * as default`, and no other spelling. An author who gets its error can write `import * as Name` with `export { Name }`: the lint passes, and the consumer still gets TS2883. A rule of our own is right only because it reports those spellings too.
- **Another rule of a community plugin.** `prefer-export-from` of `eslint-plugin-unicorn` reports `import * as Name` with `export { Name }`, but it asks for `export * as Name from`, and it does not report `export default Name`. `avoid-re-export-all` of `eslint-plugin-import-x` skips `export type *` and reports `export * from`, and its `no-namespace` reports imports only. `no-restricted-exports` of ESLint restricts names, not the form. `no-unsafe-property-key` of `eslint-plugin-unicorn` asks for a string or a symbol key. No rule that we found reports a symbol key.
- **An entry of `no-restricted-syntax`.** It could report `export * as Name`, but that key belongs to the repo ([ADR 0001](./0001-one-key-per-check.md)), and a selector cannot follow a namespace import to its export.
- **`isolatedDeclarations`.** It refuses a symbol key on a class, but not in an interface, and it had 924 errors in 36 of 65 projects.
- **Allow the symbols of npm packages.** It leaves the same error to the consumer.

## Consequences

- A type that must state information gives it a member with a string name, and the value holds it. State that only one copy of the module reads goes into a `#private` field. If other copies of the module read it, as with `Symbol.for`, make it a `private` member, or let the value hold it and leave it out of the type.
- An allowed key of an `@types` package still breaks a consumer. A consumer that spreads a type with `[inspect.custom]()` and does not import `inspect` gets TS4023. We accept this, because Node reads the member by that key only.
- `no-own-symbol-key` also reports a type that no consumer can meet: a type local to a function, a type that never reaches an entry, or a type of an app that publishes nothing. The syntax of one file cannot tell these from a type that a consumer meets.
- `no-own-symbol-key` misses a symbol key that no member spells: a mapped type or a `Record` over `typeof own`, and an object literal whose type is inferred, such as `return { [own]: 1 }`. A consumer that spreads such a value gets TS4023.
- `no-namespace-export` reads one file at a time. It does not report `export { Name } from './names.ts'` when `names.ts` makes the namespace. It reports `names.ts`, unless that file is in another package or is not checked.
- `no-namespace-export` does not report `export const Other = Name`, which API Extractor reports, or `export import Other = Name`, which `erasableSyntaxOnly` of TypeScript refuses.
- `no-namespace-export` also reports the namespace of another package, such as `export * as Name from 'dep'`, although a consumer that has the package can name its types: TypeScript writes `import("dep").Type`.
- A repo with findings fixes them when it installs the release. On 2026-12-26 four repos have findings: deepagents 10 (9 symbol keys and 1 namespace), elt 2, sdk-it 15 and meddit 1, all symbol keys in the last three. There is a backlog item in each repo.

## Confirmation

- `src/public-types/no-own-symbol-key.test.ts` and `src/public-types/no-namespace-export.test.ts` hold the cases of each point of the decision, and `src/base/public-types.test.ts` holds the files that `base` checks.
- On 2026-12-25 the rules reported, in the files as they were before their fixes, 12 of the 13 symbol keys that the design's probe had listed, and `EngineApi` of `@zukhruf/docker`. The 13th is the object literal of `primitive()`.
- On the same day `no-own-symbol-key` reported two keys in the packages, both in `src/testing` of `@zukhruf/mutex`, which the package does not ship.
