import assert from 'node:assert/strict';
import vm from 'node:vm';

import { test } from '@zukhruf/parameterized-test';

import { ErrorScope } from './index.ts';
import * as docker from './testing/docker-errors.ts';

// A module that Node loads again under another URL is a second module record,
// with classes and a scope of its own: the second copy of a package that a
// host loads when it links another package which brings its own copy.
async function secondCopy(): Promise<typeof docker> {
  const copy: typeof docker = await import(
    new URL('./testing/docker-errors.ts?copy', import.meta.url).href
  );
  return copy;
}

void test('an error that a second copy of a package throws is an instance of the leaf of the first copy', async () => {
  const copy = await secondCopy();

  const error = new copy.ContainerNotFoundError('no such container: web');

  assert.notEqual(copy.ContainerNotFoundError, docker.ContainerNotFoundError);
  assert.ok(error instanceof docker.ContainerNotFoundError);
});

void test('a leaf branded through a second copy of @zukhruf/errors and a leaf branded through the first recognize each other', async () => {
  const errorsCopy: typeof import('./index.ts') = await import(
    new URL('./index.ts?copy', import.meta.url).href
  );
  const first = new ErrorScope('@zukhruf/pool');
  const second = new errorsCopy.ErrorScope('@zukhruf/pool');
  class FirstDisposedError extends Error {
    override readonly name = 'DisposedError';
    static {
      first.brand(this, 'DisposedError');
    }
  }
  class SecondDisposedError extends Error {
    override readonly name = 'DisposedError';
    static {
      second.brand(this, 'DisposedError');
    }
  }

  assert.notEqual(errorsCopy.ErrorScope, ErrorScope);
  assert.ok(new SecondDisposedError() instanceof FirstDisposedError);
  assert.ok(new FirstDisposedError() instanceof SecondDisposedError);
});

void test('an error of a leaf of a second copy is an instance of each family above it and of its leaf, and of no sibling', async () => {
  const copy = await secondCopy();

  const notFound = new copy.ContainerNotFoundError();
  const request = new copy.EngineRequestError();
  const connection = new copy.ConnectionFailedError();

  assert.deepEqual(
    [
      notFound instanceof docker.DockerError,
      notFound instanceof docker.DockerEngineError,
      notFound instanceof docker.ContainerNotFoundError,
      notFound instanceof docker.ConnectionFailedError,
      notFound instanceof docker.EngineRequestError,
    ],
    [true, true, true, false, false],
  );
  assert.equal(request instanceof docker.ContainerNotFoundError, false);
  assert.deepEqual(
    [
      connection instanceof docker.DockerError,
      connection instanceof docker.DockerEngineError,
    ],
    [true, false],
  );
});

const leaves = [
  docker.ConnectionFailedError,
  docker.EngineRequestError,
  docker.ContainerNotFoundError,
];

void test.each(leaves, (leaf) =>
  test(`a ${leaf.name} is an instance of no other leaf: each class has its own key`, () => {
    const error = new leaf();
    const others = leaves.filter((other) => other !== leaf);

    assert.equal(others.length, leaves.length - 1);
    assert.deepEqual(
      others.filter((other) => error instanceof other).map(({ name }) => name),
      [],
    );
  }),
);

void test('a plain Error with the name, the message and the fields of an error is not an instance of its class', () => {
  const error = new docker.ContainerNotFoundError('no such container: web');

  const lookalike = Object.assign(new Error(error.message), error, {
    name: error.name,
  });

  assert.equal(lookalike.name, 'ContainerNotFoundError');
  assert.equal(lookalike instanceof docker.ContainerNotFoundError, false);
  assert.equal(lookalike instanceof docker.DockerError, false);
});

void test('a subclass with no brand of its own is checked by its prototype chain', () => {
  class HostError extends docker.ContainerNotFoundError {}

  const fromSubclass = new HostError();
  const fromLeaf = new docker.ContainerNotFoundError();

  assert.ok(fromSubclass instanceof HostError);
  assert.ok(fromSubclass instanceof docker.ContainerNotFoundError);
  assert.ok(fromSubclass instanceof docker.DockerError);
  assert.equal(fromLeaf instanceof HostError, false);
});

void test('an error of a leaf is not an instance of a class that is not branded and not in its chain', () => {
  class UnrelatedError extends Error {}

  const error = new docker.ContainerNotFoundError();

  assert.equal(error instanceof UnrelatedError, false);
});

const thrownValues: readonly unknown[] = [
  undefined,
  null,
  'ContainerNotFoundError',
  42,
];

void test.each(thrownValues, (thrown) =>
  test(`a thrown ${String(thrown)} is an instance of no leaf and no family, and the check does not throw`, () => {
    assert.equal(thrown instanceof docker.ContainerNotFoundError, false);
    assert.equal(thrown instanceof docker.DockerError, false);
  }),
);

void test('an error rebuilt without its constructor, as @zukhruf/rpc rebuilds one, is an instance of its leaf and families in every copy', async () => {
  const copy = await secondCopy();

  const rebuilt: unknown = Reflect.construct(
    Error,
    ['no such container: web'],
    copy.ContainerNotFoundError,
  );

  assert.ok(rebuilt instanceof docker.ContainerNotFoundError);
  assert.ok(rebuilt instanceof docker.DockerEngineError);
  assert.ok(rebuilt instanceof copy.ContainerNotFoundError);
});

void test('an object that only borrows the prototype of a class is no instance: it is no real error', () => {
  const borrowed: unknown = Object.create(
    docker.ContainerNotFoundError.prototype,
  );

  assert.equal(borrowed instanceof docker.ContainerNotFoundError, false);
  assert.equal(borrowed instanceof docker.DockerError, false);
});

void test('an error of another realm whose class has the same key is an instance', () => {
  const context = vm.createContext({ ErrorScope });

  const error: unknown = vm.runInContext(
    `
    const errors = new ErrorScope('@zukhruf/docker');
    class ContainerNotFoundError extends Error {
      name = 'ContainerNotFoundError';
      static {
        errors.brand(this, 'ContainerNotFoundError');
      }
    }
    new ContainerNotFoundError('no such container: web');
    `,
    context,
  );

  assert.notEqual(vm.runInContext('Error', context), Error);
  assert.ok(error instanceof docker.ContainerNotFoundError);
});

void test('the key is Symbol.for of the package and the name, so a version that put that key on its prototype by hand is recognized', () => {
  class OlderContainerNotFoundError extends Error {}
  Object.defineProperty(
    OlderContainerNotFoundError.prototype,
    Symbol.for('@zukhruf/docker/ContainerNotFoundError'),
    { value: true },
  );
  abstract class OlderDockerError extends Error {}
  Object.defineProperty(
    OlderDockerError.prototype,
    Symbol.for('@zukhruf/docker/DockerError'),
    { value: true },
  );
  class OlderConnectionFailedError extends OlderDockerError {}

  assert.ok(
    new OlderContainerNotFoundError() instanceof docker.ContainerNotFoundError,
  );
  assert.ok(new OlderConnectionFailedError() instanceof docker.DockerError);
});

void test('a branded class keeps its native base, with no class of this package between', () => {
  const errors = new ErrorScope('@zukhruf/statistics');
  class LevelOutOfRangeError extends RangeError {
    override readonly name = 'LevelOutOfRangeError';
    static {
      errors.brand(this, 'LevelOutOfRangeError');
    }
  }

  const error = new LevelOutOfRangeError('the level is 1.5');

  assert.ok(error instanceof RangeError);
  assert.ok(error instanceof LevelOutOfRangeError);
  assert.equal(Object.getPrototypeOf(LevelOutOfRangeError), RangeError);
  assert.equal(Object.getPrototypeOf(docker.DockerError), Error);
});

void test('the brand of a class cannot be redefined or deleted', () => {
  const errors = new ErrorScope('@zukhruf/pool');
  class DisposedError extends Error {
    override readonly name = 'DisposedError';
    static {
      errors.brand(this, 'DisposedError');
    }
  }

  assert.throws(
    () =>
      Object.defineProperty(DisposedError, Symbol.hasInstance, {
        value: () => true,
      }),
    TypeError,
  );
  assert.equal(
    Reflect.deleteProperty(
      DisposedError.prototype,
      Symbol.for('@zukhruf/pool/DisposedError'),
    ),
    false,
  );
  assert.equal(new Error() instanceof DisposedError, false);
  assert.ok(new DisposedError() instanceof DisposedError);
});

void test('a second brand of one class throws a TypeError that names the key', () => {
  const errors = new ErrorScope('@zukhruf/pool');
  class DisposedError extends Error {
    override readonly name = 'DisposedError';
    static {
      errors.brand(this, 'DisposedError');
    }
  }

  assert.throws(() => errors.brand(DisposedError, 'DisposedError'), {
    name: 'TypeError',
    message:
      '@zukhruf/pool already branded the key @zukhruf/pool/DisposedError',
  });
});

void test('a leaf with the name of a family of its scope throws the TypeError at its brand', () => {
  const errors = new ErrorScope('@zukhruf/docker');
  abstract class DockerError extends Error {
    abstract override readonly name: 'ConnectionFailedError';
    static {
      errors.brandFamily(this, 'DockerError');
    }
  }

  assert.ok(DockerError);
  assert.throws(
    () => {
      class StrayDockerError extends Error {
        override readonly name = 'DockerError';
        static {
          errors.brand(this, 'DockerError');
        }
      }
      return StrayDockerError;
    },
    {
      name: 'TypeError',
      message:
        '@zukhruf/docker already branded the key @zukhruf/docker/DockerError',
    },
  );
});

void test('two classes with one name in two modules of one scope: the load of the second module throws the TypeError', async () => {
  await import('./testing/one-name-twice/first.ts');

  await assert.rejects(import('./testing/one-name-twice/second.ts'), {
    name: 'TypeError',
    message: '@zukhruf/probe already branded the key @zukhruf/probe/SameError',
  });
});
