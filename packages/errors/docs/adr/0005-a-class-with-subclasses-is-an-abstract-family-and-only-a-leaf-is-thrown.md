# A class with subclasses is an abstract family, and only a leaf is thrown

Status: Accepted 2026-12-18 (backlog #9198). Ezz approved the design on 2026-12-18.

Changed 2026-12-18 (#9238): the scope no longer refuses a second brand of one name at load ([ADR 0002](./0002-each-package-declares-one-private-error-scope-and-the-key-is-the-package-and-the-literal-name-of-the-class.md)'s status). Two leaves of one package that declare the same literal are reported by the lint rule `zukhruf/unique-error-name` of `@zukhruf/eslint`; the Consequences below are kept as they were accepted.

Amended on 2026-12-30 by [ADR 0008](./0008-a-branded-class-has-a-constructor-that-takes-the-facts-and-writes-the-message.md): a leaf also has a constructor that takes the facts and writes the message, its own or the one of its family. The leaves of the example below have none, so `brand` refuses them today; the [README](../../README.md#brand-a-family-of-errors) shows them with one.

Amended on 2026-12-25 (#10138): `NameOf`, `OneLiteral` and `Concrete` are exported as `ErrorNameOf`, `IsOneLiteral` and `ConcreteClass`; `IsUnion` is inlined.

Decision-makers: the zukhruf session of 2026-12-18 (errors paper); Ezz approved "non-leaf error classes are abstract families (`brandFamily`), only leaves are thrown (`brand`)" ("Approve (Recommended)").

zukhruf keeps a base class for each package and one for each source, so a broad `catch` still works (memory `nuanced-error-classes`, 2026-10-20: "Keep a base class for the package and one per source"). @zukhruf/docker has such a tree: `DockerError` → `ConnectionFailedError`, …, `DockerEngineError` → `ContainerNotFoundError`, …. Docker throws `DockerError` and `DockerEngineError` themselves too, for the cases whose handling is the same as their base's.

ADR 0002 keys a class by its literal `name`. A base that is thrown itself needs one literal name of its own, and its subclasses need theirs, but TypeScript lets a subclass override `name` only with a subtype of the base's type. So the base must type `name` as a union, `'DockerEngineError' | 'ContainerNotFoundError' | …`, and then the check of ADR 0002 accepts any name of the union as its key: `errors.brand(this, 'ContainerNotFoundError')` in `DockerEngineError` compiles (probe of 2026-12-18). The type allows a state that makes no sense: a base keyed by its subclass's name, which then answers `instanceof` for its sibling's errors.

Scott Meyers, _More Effective C++_, Item 33: "Make non-leaf classes abstract." A class that is both a concrete thing and the base of other things mixes two concepts. Split them: the base only groups, and each thing that is thrown is a leaf.

## Decision

A class with subclasses is a **family**: `abstract`, never thrown, branded with `errors.brandFamily(this, '<name>')`. Its `name` is `abstract override readonly name: <the union of its leaves' names>`, and its key is its own name, which is none of its leaves' names. A **leaf** is concrete, has exactly one literal `name`, and is branded with `errors.brand(this, '<name>')`. "Family" is the paper's own word: Go and .NET have no term for a base error that only groups.

```ts
type AnyErrorClass = abstract new (...args: never[]) => Error;
type NameOf<C extends AnyErrorClass> = InstanceType<C>['name'];
type IsUnion<T, U = T> = T extends unknown
  ? [U] extends [T]
    ? false
    : true
  : never;
type OneLiteral<N extends string> = string extends N
  ? false
  : true extends IsUnion<N>
    ? false
    : true;
type Concrete = new (...args: never[]) => unknown;

export class ErrorScope<const P extends `@${string}/${string}`> {
  constructor(pkg: P);
  brand<const C extends AnyErrorClass>(
    errorClass: C &
      (C extends Concrete ? unknown : never) &
      (OneLiteral<NameOf<C>> extends true ? unknown : never),
    name: NoInfer<NameOf<C>>,
  ): void;
  brandFamily<const C extends AnyErrorClass, const K extends string>(
    familyClass: C &
      (C extends Concrete ? never : unknown) &
      (string extends NameOf<C> ? never : unknown),
    name: K & (K extends NameOf<C> ? never : unknown),
  ): void;
}
```

The docker shape, worked through:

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

The `name` of a `DockerError` is the union of its leaves' names, so a `switch (error.name)` over a `DockerError` is exhaustive with its three leaves and passes `noImplicitReturns`.

The compiler refuses five mistakes of a hierarchy (probe `tsprobe/tree2-mutated.ts`, TypeScript 7.0.2):

| Mistake                                                   | Code   | What the compiler says                                                                                     |
| --------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------- |
| A family is thrown: `new DockerError()`                   | TS2511 | `Cannot create an instance of an abstract class.`                                                          |
| A family is keyed by one of its leaves' names             | TS2345 | `Argument of type '"A"' is not assignable to parameter of type 'never'.`                                   |
| A concrete class with a union `name` is branded as a leaf | TS2345 | `Argument of type 'typeof ConcreteFamily' is not assignable to parameter of type 'never'.`                 |
| A concrete class is branded as a family                   | TS2345 | `Argument of type 'typeof NotAFamily' is not assignable to parameter of type 'never'.`                     |
| A leaf's `name` is outside its family's union             | TS2416 | `Property 'name' in type 'Stray' is not assignable to the same property in base type 'DockerEngineError'.` |

A subclass of a leaf cannot take a name of its own either: the leaf's `name` is one literal, so any other literal is TS2416 (probe `tsprobe/leaf-sub.ts`).

## Considered Options

- **A concrete base with a union `name`, and a check at load** that the key given is the base's own. It works, but the type still allows the base keyed by a subclass's name, and only a run catches it. Ezz rejected it: "never let an illegal state be representable".
- **Leaves only, with no branded base.** Each thrown class is branded, and a base is a plain class. A `catch` of the base then tests the prototype chain of one copy, so an error of the other copy fails `instanceof DockerError`: the dual package hazard comes back for every broad catch (ADR 0001).
- **An abstract family with its own key, and branded leaves.** This option was selected.

## Consequences

- An error of any copy is an instance of its leaf and of each family above it, and of no sibling leaf (probe `tsprobe/tree2-run.ts`, Node 26.14.0: a `ContainerNotFoundError` of the other copy is an instance of `DockerError`, `DockerEngineError` and `ContainerNotFoundError`, and not of `ConnectionFailedError`; an `EngineRequestError` is not a `ContainerNotFoundError`).
- A case that a package threw as the base itself gets its own leaf, such as `EngineRequestError`. This does not add a class with its parent's handling (memory `nuanced-error-classes`): the leaf takes the place of the thrown base, and the family is what a broad `catch` tests.
- Pool, capricious cli and deepagents text2sql have only leaves, so nothing changes for them. Docker throws `DockerError` (`container-process.ts`, `containers.ts`, `multiplexed-stream.ts`) and `DockerEngineError` (`engine-client.ts`, `progress.ts`, `build-progress.ts`) directly today; each becomes a family with a new leaf when docker moves onto the package (#6274, parked).
- The compiler sees one statement at a time, so it cannot see two leaves of one package that declare the same literal in two modules. The scope refuses that at load ([ADR 0002](./0002-each-package-declares-one-private-error-scope-and-the-key-is-the-package-and-the-literal-name-of-the-class.md)).
- TypeScript has no `final`, so the compiler does not stop a class that `extends` a leaf and keeps the leaf's name without a brand. Such a class is an instance of the leaf, and its own `instanceof` is the prototype chain (ADR 0001). `zukhruf/no-leaf-error-subclass` of `@zukhruf/eslint` reports it ([eslint ADR 0023](../../../eslint/docs/adr/0023-the-error-scope-rules-read-the-program-of-the-linted-file.md)), except for a leaf that only a `.d.ts` declares, such as one of a package installed from npm.

## Confirmation

- Probe `tsprobe/tree2.ts` (main session, TypeScript 7.0.2): exit 0, with the exhaustive `switch` over a `DockerError` under `noImplicitReturns`.
- Probe `tsprobe/tree2-mutated.ts`, the same file without its `@ts-expect-error` lines: TS2511, TS2345 three times and TS2416, as in the table.
- Probe `tsprobe/tree2-run.ts` (Node 26.14.0): `true true true | not ConnFailed: true` and `EngineRequest is not NotFound: true`.
- Requirements 13 to 16 of the [README](../../README.md#requirements) are rows of the package's tests and `@ts-expect-error` lines of its type tests.
