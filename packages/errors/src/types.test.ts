// Claims that only the type checker sees (ADRs 0002, 0005 and 0006, requirements
// 11, 14, 15, 16 and 25 of the README). They hold when typecheck passes: each
// expected error must meet an error, and each Equal must be true.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ErrorScope, type WritesItsMessage, report } from './index.ts';
import {
  ConnectionFailedError,
  ContainerNotFoundError,
  DockerEngineError,
  DockerError,
} from './testing/docker-errors.ts';

type Equal<A, B> =
  (<T>(value: T) => T extends A ? 1 : 2) extends <T>(
    value: T,
  ) => T extends B ? 1 : 2
    ? true
    : false;
/** Takes only the proof of a claim: `true satisfies Equal<…>` compiles only when the types are equal. */
const holds = (_proof: true): void => {};

void test('instanceof narrows to the exact class, a leaf and a family alike', () => {
  const caught: unknown = new ContainerNotFoundError();

  if (caught instanceof ContainerNotFoundError) {
    holds(true satisfies Equal<typeof caught, ContainerNotFoundError>);
  }
  if (caught instanceof DockerEngineError) {
    holds(true satisfies Equal<typeof caught, DockerEngineError>);
  }
  if (caught instanceof DockerError) {
    holds(true satisfies Equal<typeof caught, DockerError>);
  }
  assert.ok(caught instanceof DockerError);
});

void test("a switch over a family's name is exhaustive with its leaves", () => {
  function handling(error: DockerError): 'reconnect' | 'retry' | 'recreate' {
    switch (error.name) {
      case 'ConnectionFailedError':
        return 'reconnect';
      case 'EngineRequestError':
        return 'retry';
      case 'ContainerNotFoundError':
        return 'recreate';
    }
  }

  assert.equal(handling(new ConnectionFailedError()), 'reconnect');
});

void test('a family cannot be constructed', () => {
  // @ts-expect-error TS2511: a family is abstract, so it is never thrown
  const family: unknown = new DockerError();

  assert.ok(Error.isError(family));
});

void test('brand refuses an abstract class, a name that is string or a union, and the name of another class', () => {
  const errors = new ErrorScope('@zukhruf/probe');
  abstract class AbstractLeaf extends Error {
    override readonly name = 'AbstractLeaf';
    constructor() {
      super('A leaf is concrete');
    }
  }
  class Loose extends Error {
    constructor() {
      super('The class has no literal name');
    }
  }
  class ConcreteFamily extends Error {
    override readonly name: 'C' | 'D' = 'C';
    constructor() {
      super('The class has two names');
    }
  }
  class Named extends Error {
    override readonly name = 'Named';
    constructor() {
      super('The class has a name');
    }
  }

  // @ts-expect-error TS2345: an abstract class is a family, never a leaf
  errors.brand(AbstractLeaf, 'AbstractLeaf');
  // @ts-expect-error TS2345: the class has no literal name
  errors.brand(Loose, 'Loose');
  // @ts-expect-error TS2345: a concrete class with a union name is no leaf
  errors.brand(ConcreteFamily, 'C');
  // @ts-expect-error TS2345: the key names another class
  errors.brand(Named, 'JobFailedError');

  assert.equal(new Named().name, 'Named');
});

void test('brandOperational refuses what brand refuses: an abstract class, a name that is string or a union, and the name of another class', () => {
  const errors = new ErrorScope('@zukhruf/probe');
  abstract class AbstractLeaf extends Error {
    override readonly name = 'AbstractLeaf';
    constructor() {
      super('A leaf is concrete');
    }
  }
  class Loose extends Error {
    constructor() {
      super('The class has no literal name');
    }
  }
  class ConcreteFamily extends Error {
    override readonly name: 'C' | 'D' = 'C';
    constructor() {
      super('The class has two names');
    }
  }
  class Named extends Error {
    override readonly name = 'Named';
    constructor() {
      super('The class has a name');
    }
  }

  // @ts-expect-error TS2345: an abstract class is a family, never a leaf
  errors.brandOperational(AbstractLeaf, 'AbstractLeaf');
  // @ts-expect-error TS2345: the class has no literal name
  errors.brandOperational(Loose, 'Loose');
  // @ts-expect-error TS2345: a concrete class with a union name is no leaf
  errors.brandOperational(ConcreteFamily, 'C');
  // @ts-expect-error TS2345: the key names another class
  errors.brandOperational(Named, 'JobFailedError');

  assert.equal(new Named().name, 'Named');
});

void test('brand refuses a class that inherits the constructor of a native error, also through its family', () => {
  const errors = new ErrorScope('@zukhruf/probe');
  class FromError extends Error {
    override readonly name = 'FromError';
  }
  class FromTypeError extends TypeError {
    override readonly name = 'FromTypeError';
  }
  class FromRangeError extends RangeError {
    override readonly name = 'FromRangeError';
  }
  class FromAggregateError extends AggregateError {
    override readonly name = 'FromAggregateError';
  }
  class FromSuppressedError extends SuppressedError {
    override readonly name = 'FromSuppressedError';
  }
  abstract class Family extends Error {
    abstract override readonly name: 'Leaf' | 'OtherLeaf';
  }
  class Leaf extends Family {
    override readonly name = 'Leaf';
  }

  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brand(FromError, 'FromError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brand(FromTypeError, 'FromTypeError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brand(FromRangeError, 'FromRangeError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brand(FromAggregateError, 'FromAggregateError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brand(FromSuppressedError, 'FromSuppressedError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brand(Leaf, 'Leaf');

  assert.equal(new Leaf().name, 'Leaf');
});

void test('brandOperational refuses a class that inherits the constructor of a native error, also through its family', () => {
  const errors = new ErrorScope('@zukhruf/probe');
  class FromError extends Error {
    override readonly name = 'FromError';
  }
  class FromTypeError extends TypeError {
    override readonly name = 'FromTypeError';
  }
  class FromRangeError extends RangeError {
    override readonly name = 'FromRangeError';
  }
  class FromAggregateError extends AggregateError {
    override readonly name = 'FromAggregateError';
  }
  class FromSuppressedError extends SuppressedError {
    override readonly name = 'FromSuppressedError';
  }
  abstract class Family extends Error {
    abstract override readonly name: 'Leaf' | 'OtherLeaf';
  }
  class Leaf extends Family {
    override readonly name = 'Leaf';
  }

  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brandOperational(FromError, 'FromError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brandOperational(FromTypeError, 'FromTypeError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brandOperational(FromRangeError, 'FromRangeError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brandOperational(FromAggregateError, 'FromAggregateError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brandOperational(FromSuppressedError, 'FromSuppressedError');
  // @ts-expect-error TS2345: the class has no constructor of its own
  errors.brandOperational(Leaf, 'Leaf');

  assert.equal(new Leaf().name, 'Leaf');
});

void test('brand takes a class whose own constructor has no parameters, only options, a fact, or a fact and options', () => {
  const errors = new ErrorScope('@zukhruf/probe');
  class NoParameters extends Error {
    override readonly name = 'NoParameters';
    constructor() {
      super('The pool is disposed');
    }
  }
  class OnlyOptions extends Error {
    override readonly name = 'OnlyOptions';
    constructor(options?: ErrorOptions) {
      super('The pool is disposed', options);
    }
  }
  class Fact extends Error {
    override readonly name = 'Fact';
    constructor(term: string) {
      super(`The term ${term} is not defined`);
    }
  }
  class FactAndOptions extends Error {
    override readonly name = 'FactAndOptions';
    constructor(term: string, options: ErrorOptions) {
      super(`The term ${term} is not defined`, options);
    }
  }
  class Members extends AggregateError {
    override readonly name = 'Members';
    constructor(errors: readonly Error[]) {
      super(errors, 'Each attempt failed');
    }
  }

  class FailedEnd extends SuppressedError {
    override readonly name = 'FailedEnd';
    constructor(error: unknown, suppressed: unknown) {
      super(error, suppressed, 'The start failed, and so did its end');
    }
  }
  class TwoFactsAndANote extends Error {
    override readonly name = 'TwoFactsAndANote';
    constructor(host: string, port: number, note?: string) {
      super(`${host}:${port} refused the connection (${note ?? 'no note'})`);
    }
  }

  errors.brand(NoParameters, 'NoParameters');
  errors.brand(OnlyOptions, 'OnlyOptions');
  errors.brand(Fact, 'Fact');
  errors.brand(FactAndOptions, 'FactAndOptions');
  errors.brand(Members, 'Members');
  errors.brand(FailedEnd, 'FailedEnd');
  errors.brand(TwoFactsAndANote, 'TwoFactsAndANote');

  assert.ok(new Members([]) instanceof Members);
});

void test('brand refuses a constructor of its own that has the parameters of Error, with a text that names the way out, and takes it with the string required', () => {
  const errors = new ErrorScope('@zukhruf/probe');
  class OptionalFact extends Error {
    override readonly name = 'OptionalFact';
    constructor(path?: string, options?: ErrorOptions) {
      super(`${path ?? 'The settings file'} is missing`, options);
    }
  }
  class RequiredFact extends Error {
    override readonly name = 'RequiredFact';
    constructor(path: string | undefined, options?: ErrorOptions) {
      super(`${path ?? 'The settings file'} is missing`, options);
    }
  }

  // @ts-expect-error TS2345: the compiler cannot tell the constructor from the one of Error
  errors.brand(OptionalFact, 'OptionalFact');
  errors.brand(RequiredFact, 'RequiredFact');
  holds(
    true satisfies Equal<
      WritesItsMessage<typeof OptionalFact>,
      'This constructor has the parameters of a native error: write one that takes the facts and writes the message. If it does so already, make its optional string required, as in (path: string | undefined)'
    >,
  );

  assert.equal(new OptionalFact().message, 'The settings file is missing');
});

void test('a report holds the message of an operational error or the stack text of an unexpected one, never both', () => {
  const reported = report(new Error('boom'));

  if (reported.kind === 'operational') {
    holds(true satisfies Equal<keyof typeof reported, 'kind' | 'message'>);
  } else {
    holds(true satisfies Equal<keyof typeof reported, 'kind' | 'stack'>);
  }
  assert.equal(reported.kind, 'unexpected');
});

void test('brandFamily refuses a concrete class, a name that is string, and a key that is one of its leaves names', () => {
  const errors = new ErrorScope('@zukhruf/probe');
  class NotAFamily extends Error {
    override readonly name: 'E' | 'F' = 'E';
  }
  abstract class LooseFamily extends Error {}
  abstract class Family extends Error {
    abstract override readonly name: 'A' | 'B';
  }

  // @ts-expect-error TS2345: a concrete class is no family
  errors.brandFamily(NotAFamily, 'NotAFamily');
  errors.brandFamily(
    // @ts-expect-error TS2345: a family's name is the union of its leaves' names, not string
    LooseFamily,
    'LooseFamily',
  );
  // @ts-expect-error TS2345: a family is keyed by one of its leaves' names
  errors.brandFamily(Family, 'A');

  assert.equal(new NotAFamily().name, 'E');
});

void test('a scope takes only a scoped npm name', () => {
  // @ts-expect-error TS2345: the scope is not a scoped npm name
  const scope = new ErrorScope('pool');

  assert.ok(scope instanceof ErrorScope);
});

void test("a leaf's name is one of its family's names, and a subclass of a leaf keeps the leaf's name", () => {
  class StrayError extends DockerEngineError {
    // @ts-expect-error TS2416: the name is outside the family's union
    override readonly name = 'StrayError';
  }
  class HostError extends ContainerNotFoundError {
    // @ts-expect-error TS2416: a subclass of a leaf has no name of its own
    override readonly name = 'HostError';
  }

  assert.ok(new StrayError() instanceof DockerError);
  assert.ok(new HostError() instanceof ContainerNotFoundError);
});
