// Claims that only the type checker sees (ADRs 0002, 0005 and 0006, requirements
// 11, 14, 15, 16 and 25 of the README). They hold when typecheck passes: each
// expected error must meet an error, and each Equal must be true.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ErrorScope, report } from './index.ts';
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
  }
  class Loose extends Error {}
  class ConcreteFamily extends Error {
    override readonly name: 'C' | 'D' = 'C';
  }
  class Named extends Error {
    override readonly name = 'Named';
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
  }
  class Loose extends Error {}
  class ConcreteFamily extends Error {
    override readonly name: 'C' | 'D' = 'C';
  }
  class Named extends Error {
    override readonly name = 'Named';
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
