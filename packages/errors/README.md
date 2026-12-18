# @zukhruf/errors

Make `error instanceof SomeError` true for an error of any copy of its package. One process can load two copies of a package: two installed versions, the source and the build of a workspace, or two bundles. Each copy has its own class object, and `instanceof` compares objects, so a `catch` that tests the class of one copy misses the error that the other copy threw. This is the **dual package hazard**. The package puts a key from the global symbol registry on the prototype of each error class, and gives the class a `Symbol.hasInstance` that reads the key ([ADR 0001](./docs/adr/0001-an-error-is-recognized-across-copies-by-a-symbol-for-key-on-its-prototype.md)).

The compiler checks each key: a package declares its scope once, and each class gives its own literal `name` ([ADR 0002](./docs/adr/0002-each-package-declares-one-private-error-scope-and-the-key-is-the-package-and-the-literal-name-of-the-class.md)). Only a leaf is thrown: a class with subclasses is an abstract family ([ADR 0005](./docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)). A class keeps its own base, `Error`, `TypeError` or `RangeError` ([ADR 0003](./docs/adr/0003-a-class-is-branded-by-a-call-in-its-static-block-with-no-base-class-mixin-or-decorator.md)).

The words in these documents have one meaning each. See [GLOSSARY.md](./GLOSSARY.md).

## Use it

```sh
npm install @zukhruf/errors
```

## Brand the errors of a package

Each package declares one scope, private to its module, with its npm name. Each error class that is thrown is a leaf: it gives its `name` as one literal and brands itself in its static block.

```ts
import { ErrorScope } from '@zukhruf/errors';

const errors = new ErrorScope('@zukhruf/pool');

/** A wait or a call of a Pool after its disposal. .NET's ObjectDisposedException. */
export class DisposedError extends Error {
  override readonly name = 'DisposedError';
  static {
    errors.brand(this, 'DisposedError');
  }
  constructor() {
    super('The pool is disposed: it sends and waits no more. Make a new Pool.');
  }
}
```

The key of `DisposedError` is `Symbol.for('@zukhruf/pool/DisposedError')`. The compiler refuses three mistakes (probe `tsprobe/leaf-checks.ts`, TypeScript 7.0.2, TS2345 each):

| Mistake                                          | What the compiler says                                          |
| ------------------------------------------------ | --------------------------------------------------------------- |
| The key names another class                      | `'"DisposedError"' is not assignable to '"JobFailedError"'`     |
| The class has no literal `name` (`name: string`) | `'typeof Loose' is not assignable to parameter of type 'never'` |
| The scope is not a scoped npm name (`'pool'`)    | ``'"pool"' is not assignable to '`@${string}/${string}`'``      |

Two leaves of one package that declare the same literal, in two modules, compile: the compiler checks one call at a time. The scope refuses the second brand at the load of its module (see [Errors](#errors)).

Keep the scope in the module, unexported. A package that exports it lets another package brand a class with its keys.

## Brand a family of errors

A class with subclasses is a family: `abstract`, never thrown, with a `name` typed as the union of its leaves' names, branded with `brandFamily` and a key of its own that is none of its leaves' names ([ADR 0005](./docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)). Scott Meyers, _More Effective C++_, Item 33: "Make non-leaf classes abstract."

```ts
const errors = new ErrorScope('@zukhruf/docker');
type EngineName = 'EngineRequestError' | 'ContainerNotFoundError';

export abstract class DockerError extends Error {
  abstract override readonly name: 'ConnectionFailedError' | EngineName;
  static {
    errors.brandFamily(this, 'DockerError');
  }
}
export class ConnectionFailedError extends DockerError {
  override readonly name = 'ConnectionFailedError';
  static {
    errors.brand(this, 'ConnectionFailedError');
  }
}
export abstract class DockerEngineError extends DockerError {
  abstract override readonly name: EngineName;
  static {
    errors.brandFamily(this, 'DockerEngineError');
  }
}
export class EngineRequestError extends DockerEngineError {
  override readonly name = 'EngineRequestError';
  static {
    errors.brand(this, 'EngineRequestError');
  }
}
export class ContainerNotFoundError extends DockerEngineError {
  override readonly name = 'ContainerNotFoundError';
  static {
    errors.brand(this, 'ContainerNotFoundError');
  }
}
```

An error of any copy is an instance of its leaf and of each family above it, and of no sibling: a `ContainerNotFoundError` of the other copy is an instance of `DockerError`, `DockerEngineError` and `ContainerNotFoundError`, not of `ConnectionFailedError` (probe `tsprobe/tree2-run.ts`, Node 26.14.0). The compiler refuses five mistakes of a hierarchy (probe `tsprobe/tree2-mutated.ts`, TypeScript 7.0.2):

| Mistake                                                   | Code   | What the compiler says                                                                  |
| --------------------------------------------------------- | ------ | --------------------------------------------------------------------------------------- |
| A family is thrown: `new DockerError()`                   | TS2511 | `Cannot create an instance of an abstract class.`                                       |
| A family is keyed by one of its leaves' names             | TS2345 | `'"A"' is not assignable to parameter of type 'never'`                                  |
| A concrete class with a union `name` is branded as a leaf | TS2345 | `'typeof ConcreteFamily' is not assignable to parameter of type 'never'`                |
| A concrete class is branded as a family                   | TS2345 | `'typeof NotAFamily' is not assignable to parameter of type 'never'`                    |
| A leaf's `name` is outside its family's union             | TS2416 | `Property 'name' in type 'Stray' is not assignable to the same property in base type …` |

## Catch an error of a package

```ts
import { DisposedError, JobFailedError } from '@zukhruf/pool';

try {
  await pool.run(job);
} catch (error) {
  if (error instanceof DisposedError) return reopen();
  if (error instanceof JobFailedError) return retry(error);
  throw error;
}
```

`instanceof` is true for an error of any copy and any version of `@zukhruf/pool` that brands the class with the same key, and false for a plain `Error` with the same name. A family catches every leaf below it: `error instanceof DockerEngineError` is true for an `EngineRequestError` and a `ContainerNotFoundError` of any copy.

## Switch over the errors of a package

Each class has a literal `name`, so a union of the classes is a discriminated union, and a `switch` over `name` is exhaustive:

```ts
type PoolError = DisposedError | JobFailedError;

function next(error: PoolError): 'reopen' | 'retry' {
  switch (error.name) {
    case 'DisposedError':
      return 'reopen';
    case 'JobFailedError':
      return 'retry';
  }
}
```

The probe passes with `noImplicitReturns`: the compiler knows that the two cases cover the union. A family's `name` is already this union, so a `switch (error.name)` over a `DockerError` is exhaustive with its three leaves (probe `tsprobe/tree2.ts`). Narrow first with `instanceof`, not with `name`: a plain `Error` can carry any name.

## Send an error to another thread

No brand crosses a thread. `structuredClone` and `postMessage` turn an error of a custom class into a plain `Error`: the name becomes `Error`, own fields are dropped and symbol keys never cross (survey, Node 26.14.0). [@zukhruf/rpc](../rpc/README.md) sends an error as data and rebuilds it from a list of classes with `Reflect.construct`, without its constructor ([rpc ADR 0002](../rpc/docs/adr/0002-an-error-crosses-as-data-and-is-rebuilt-from-a-list-of-classes-without-its-constructor.md)). The key is on the prototype, so the rebuilt error is an instance of the class of every copy (probe `brandprobe/run.ts`: `proto rebuilt w/o ctor true`).

## API

```ts
type AnyErrorClass = abstract new (...args: never[]) => Error;
type NameOf<C extends AnyErrorClass> = InstanceType<C>['name'];
type IsUnion<T, U = T> = T extends unknown
  ? [U] extends [T]
    ? false
    : true
  : never;
/** One literal name: not string, not a union. */
type OneLiteral<N extends string> = string extends N
  ? false
  : true extends IsUnion<N>
    ? false
    : true;
type Concrete = new (...args: never[]) => unknown;

/** The errors of one package. Keys are '<package>/<name>'. */
export class ErrorScope<const P extends `@${string}/${string}`> {
  constructor(pkg: P);
  /**
   * Brands a leaf: a concrete class with one literal `name`, which is its key.
   * Makes `instanceof errorClass` recognize an error of any copy of the
   * package, and an error rebuilt without its constructor.
   */
  brand<const C extends AnyErrorClass>(
    errorClass: C &
      (C extends Concrete ? unknown : never) &
      (OneLiteral<NameOf<C>> extends true ? unknown : never),
    name: NoInfer<NameOf<C>>,
  ): void;
  /**
   * Brands a family: an abstract class whose `name` is the union of its
   * leaves' names. Its key is `name`, which is none of its leaves' names.
   */
  brandFamily<const C extends AnyErrorClass, const K extends string>(
    familyClass: C &
      (C extends Concrete ? never : unknown) &
      (string extends NameOf<C> ? never : unknown),
    name: K & (K extends NameOf<C> ? never : unknown),
  ): void;
}
```

### Each call and what it does

| Call                                                                       | What happens underneath                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new ErrorScope('@zukhruf/pool')`                                          | Keeps the package name. Nothing global changes.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `errors.brand(this, 'DisposedError')`                                      | Defines `Symbol.for('@zukhruf/pool/DisposedError')` on `DisposedError.prototype` with the value `true`, and defines `DisposedError[Symbol.hasInstance]`. Both are non-writable and non-configurable. `name` is left to the class.                                                                                                                                                                                                                 |
| `errors.brandFamily(this, 'DockerError')`                                  | The same as `brand`, with the key `Symbol.for('@zukhruf/docker/DockerError')`. The key is on the family's prototype, so every leaf below it carries it.                                                                                                                                                                                                                                                                                           |
| `value instanceof DisposedError`                                           | `Error.isError(value) && value[key] === true`. The key is read through the prototype chain, so an error of a leaf passes the check of each family above it ([ADR 0004](./docs/adr/0004-the-instanceof-check-holds-only-for-a-real-error-by-error-is-error.md)).                                                                                                                                                                                   |
| `value instanceof Unbranded`                                               | A class with no brand of its own inherits the `Symbol.hasInstance` of its base. With `this` not the branded class, the check is the prototype chain: `Unbranded.prototype` is in the chain of `value`. This is Temporal's fallback. Every thrown class is a branded leaf, but TypeScript has no `final`, so a class that extends a leaf and keeps its name compiles; `zukhruf/no-leaf-error-subclass` reports it (see [Lint rules](#lint-rules)). |
| `errors.brand(this, 'DisposedError')` a second time, or for a second class | Throws a `TypeError`, `@zukhruf/pool already branded the key @zukhruf/pool/DisposedError`: the scope keeps the names it branded. See [Errors](#errors).                                                                                                                                                                                                                                                                                           |

## Errors

`brand` and `brandFamily` throw no error class of the package. The scope keeps each name it branded, and a second brand of one name throws a `TypeError` of its own, `<package> already branded the key <package>/<name>` (probe `tsprobe/dup-run.ts`, Node 26.14.0). It covers two mistakes:

- **One class branded twice.**
- **Two classes with one name**, such as two leaves in two modules of one package that declare the same literal. The compiler cannot see this one: it checks one call at a time, and no type state crosses from one statement to the next. It is the one illegal state of a key that only a run catches. Without the refusal, both brands succeed, and each class answers `instanceof` for the other's errors.

Both happen only at the load of a module, so the module fails to load before any of its errors is thrown. It is a `TypeError` because it is a programming mistake, as Node's own errors for one. The refusal holds within one scope, which is why a package declares one; each copy of a package has its own scope, so the brands of two copies are no second brand.

## The same concepts in other systems

| Concept                                       | Other systems                                                                                                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An error's own identity                       | Go: a type defines `Is(error) bool`, and `errors.Is`/`errors.As` ask it; .NET: `catch (T e)` matches `T` and its derived types, and a filter `when (cond)` runs before the unwind                                   |
| `Symbol.for` + `hasInstance` on the prototype | Temporal `SymbolBasedInstanceOfError` (`type-helpers.ts` 193-245, a decorator); rushstack `TypeUuid` ("version-independent instanceof"); Piscina `PiscinaError` (on the base only); undici's errors (root ADR 0011) |
| `Symbol.for` key on the instance              | LangChain.js `createNamespace('langchain').sub('error').brand(Base)` (a mixin with an own field); `@portable/errors` (an own array of kinds, set in the constructor); deepagents text2sql `UnreadableSql`           |
| A string identity                             | Node core: a `code` field per error (`makeNodeErrorWithCode`), "Use `error.code` to identify an error"; Effect 4 `Data.TaggedError(tag)` with `_tag` and `Effect.catchTag`; TC39 Error `code` property (stage 2)    |
| Error from a non-error                        | `Error.isError` (ES2026, TC39 stage 4); Node `util.types.isNativeError` (`util.isNativeError` is gone in Node 26)                                                                                                   |

The libraries that solve cross-copy `instanceof` agree on `Symbol.for` with `Symbol.hasInstance`, and split on where the key lives. The prototype wins here because @zukhruf/rpc rebuilds an error without its constructor ([ADR 0001](./docs/adr/0001-an-error-is-recognized-across-copies-by-a-symbol-for-key-on-its-prototype.md)).

## Why no npm package was used

| Package            | Why it fails                                                                                                                                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@portable/errors` | Its `BaseError` stores the kinds as an own property in its constructor (the `BaseError` class of `src/errors.ts`), so an error that @zukhruf/rpc rebuilds without its constructor is not recognized (probed with the same shape). Ezz ruled it out on 2026-12-18. It also needs its base class (ADR 0003). |
| `@-xun/error`      | 114 downloads a week, and it brings `core-js`.                                                                                                                                                                                                                                                             |
| `better-result`    | `static is(e)` is plain `instanceof`, so not safe across copies.                                                                                                                                                                                                                                           |
| neverthrow, errore | Errors as returned values: another concern. zukhruf throws classes.                                                                                                                                                                                                                                        |

## Who uses it

These are the three copies of the knowledge (strike 3), which move onto the package when it ships.

| Consumer                     | Today                                                                                                                                                                                                                                                                                           | Record                                                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `@zukhruf/pool`              | `brand(errorClass, name)` in `src/errors.ts`, called after each of 7 classes: 6 errors in `src/errors.ts` and `PoolWarning` in `src/pool-warning.ts`. Pool ADR 0027 lists 6 and misses `WorkerUnavailableError`, which came later (ee9fd708); its status note at the pool's move fixes the list | #9198                                                                                                                          |
| capricious `@capricious/cli` | A copy of pool's `brand` with the prefix `@capricious/cli/`, for 22 classes; its ledger is `packages/cli/docs/copied-code.md`                                                                                                                                                                   | #9198                                                                                                                          |
| deepagents text2sql          | `UnreadableSql`: an own-property key set in the constructor and a typed `static [Symbol.hasInstance]`                                                                                                                                                                                           | #9198; a rebuild by rpc, and the narrowing of a subclass, would fail (survey; it has no subclass and does not cross rpc today) |

The three have only leaves: no branded class of theirs has a subclass, so the families of ADR 0005 change nothing for them.

Every other error class of zukhruf, about 150 classes in 31 packages, is backlog #6274, which Ezz parked on 2026-11-28. It is not part of this package's first release. Docker is the first tree among them: it throws `DockerError` and `DockerEngineError` themselves today (`container-process.ts`, `containers.ts` and `multiplexed-stream.ts` throw `DockerError`; `engine-client.ts`, `progress.ts` and `build-progress.ts` throw `DockerEngineError`). When docker moves, each becomes a family, and the cases it threw get a new leaf, such as `EngineRequestError`.

## Layer

The package imports nothing, so it is a base package, `std:base` ([root ADR 0001](../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md)). Root ADR 0001's layer table lists it in the `std:base` row.

## Scope

| Now (first release)                                                                                                                | Later                                                                                                                                       | Never                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `ErrorScope`, `brand` and `brandFamily`; pool, capricious cli and deepagents text2sql move onto it                                 | `errors.as(error, Class)` that walks `cause`, `AggregateError.errors` and `SuppressedError`, as Go's `errors.As`, at a counted third caller | A base class of this package, a mixin or a class factory (ADR 0003)                                       |
| The 18 requirement rows and pool ADR 0027's 11 mutations, as tests; the three `@zukhruf/eslint` rules of [Lint rules](#lint-rules) |                                                                                                                                             | A decorator (ADR 0003); a thrown class with subclasses, or a concrete base with a union `name` (ADR 0005) |
|                                                                                                                                    | TC39's Error `code` (`new Error(m, { code })`) once it is stage 4 and in V8                                                                 | A key set on the instance (ADR 0001)                                                                      |
|                                                                                                                                    | Every other zukhruf error class (#6274), when Ezz unparks it                                                                                | A fixed `value is Base` predicate on `Symbol.hasInstance`: it narrows `instanceof Sub` to `Base`          |
|                                                                                                                                    |                                                                                                                                             | A brand that survives `structuredClone`: symbols do not cross; @zukhruf/rpc owns that                     |

## Requirements

The tests of the code step, one row each. Rows 1 to 12 are from the survey of 2026-12-18 and pool ADR 0027's Confirmation; rows 13 to 18 are from Ezz's rulings of 2026-12-18 on families and the duplicate refusal.

1. An error built by a second module record of the same file (`import(url + '?copy')`) is an instance of the first copy's class.
2. An error is an instance of no other branded class: each class has its own key.
3. A plain `Error` with the same name, message and fields is not an instance.
4. An error of a leaf is an instance of the leaf and of each family above it; an error of a leaf is not an instance of a class that is not branded and is not in its chain; a leaf is recognized across copies.
5. `undefined`, `null`, a string and a number are not instances, and the check does not throw.
6. An error rebuilt with `Reflect.construct(nativeBase, [message], Class)`, without its constructor (rpc ADR 0002), is an instance.
7. `Object.create(Class.prototype)` is not an instance: it has no `[[ErrorData]]`.
8. The source runs under Node's type stripping and `erasableSyntaxOnly`: no decorator, enum or parameter property.
9. The key is `<package>/<name>`, the same in every version that keeps the name ([ADR 0002](./docs/adr/0002-each-package-declares-one-private-error-scope-and-the-key-is-the-package-and-the-literal-name-of-the-class.md)).
10. A leaf or a family extends `Error`, any native error or its own family, with no base of this package.
11. `instanceof` narrows to the exact class in TypeScript, a leaf and a family alike.
12. An instance from another realm (a `vm` context) with the same key is recognized.
13. An error of a leaf of a second copy is an instance of each family above it and of its leaf in the first copy, and of no sibling leaf: a `ContainerNotFoundError` is a `DockerError`, a `DockerEngineError` and a `ContainerNotFoundError`, not a `ConnectionFailedError`; an `EngineRequestError` is not a `ContainerNotFoundError` ([ADR 0005](./docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md)).
14. A family cannot be constructed: `new DockerError()` is TS2511 (a type test).
15. `brand` refuses an abstract class and a concrete class whose `name` is `string` or a union; `brandFamily` refuses a concrete class and a key that is one of its leaves' names: TS2345 each (type tests).
16. A leaf whose `name` is outside its family's union is TS2416 (a type test).
17. A second brand of one class throws `TypeError: <package> already branded the key <package>/<name>`.
18. Two classes with one name in one scope, in two modules: the load of the second module throws the same `TypeError`.

## Lint rules

The compiler checks one call at a time, so three states pass it. Three rules of [@zukhruf/eslint](../eslint/README.md) report them, in its `base` config, for every file but tests, `src/testing` and fixtures ([eslint ADR 0023](../eslint/docs/adr/0023-the-error-scope-rules-read-the-program-of-the-linted-file.md)). Ezz approved shipping them with this release on 2026-12-18.

| Rule                             | What it reports                                                                                                                                                                                                                                               | What it does not see                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zukhruf/no-leaf-error-subclass` | A class that `extends` a leaf. TypeScript has no `final`, so it compiles when it keeps the leaf's `name` (any other literal is TS2416, probe `tsprobe/leaf-sub.ts`); unbranded, it is an instance of the leaf and its own `instanceof` is the prototype chain | A leaf that only a `.d.ts` declares, such as one of a package installed from npm: the declaration has no static block. A workspace that resolves its packages to their source is read |
| `zukhruf/one-error-scope`        | A second `new ErrorScope(…)` in one package, with the file and line of the first: two scopes let two classes take one key                                                                                                                                     | A scope in a file of another TypeScript program: the rule counts the files of the linted file's program                                                                               |
| `zukhruf/no-foreign-error-scope` | A scope whose package is not the `name` of the nearest `package.json` with a name, or is not a string literal                                                                                                                                                 |                                                                                                                                                                                       |

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-an-error-is-recognized-across-copies-by-a-symbol-for-key-on-its-prototype.md): an error is recognized across copies by a `Symbol.for` key on its prototype.
- [ADR 0002](./docs/adr/0002-each-package-declares-one-private-error-scope-and-the-key-is-the-package-and-the-literal-name-of-the-class.md): each package declares one private error scope, and the key is the package and the literal name of the class.
- [ADR 0003](./docs/adr/0003-a-class-is-branded-by-a-call-in-its-static-block-with-no-base-class-mixin-or-decorator.md): a class is branded by a call in its static block, with no base class, mixin or decorator.
- [ADR 0004](./docs/adr/0004-the-instanceof-check-holds-only-for-a-real-error-by-error-is-error.md): the `instanceof` check holds only for a real error, by `Error.isError`.
- [ADR 0005](./docs/adr/0005-a-class-with-subclasses-is-an-abstract-family-and-only-a-leaf-is-thrown.md): a class with subclasses is an abstract family, and only a leaf is thrown.
