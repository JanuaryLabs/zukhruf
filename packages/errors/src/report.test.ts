import assert from 'node:assert/strict';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';

import { test } from '@testrig/parameterized';

import { type ErrorReport, ErrorScope, quote, report } from './index.ts';

const errors = new ErrorScope('@zukhruf/store');

class KeyMissingError extends Error {
  override readonly name = 'KeyMissingError';
  static {
    errors.brandOperational(this, 'KeyMissingError');
  }
  constructor(reason: string, options: ErrorOptions = {}) {
    super(reason, options);
  }
}

class PortTakenError extends RangeError {
  override readonly name = 'PortTakenError';
  static {
    errors.brandOperational(this, 'PortTakenError');
  }
  constructor(port: number, options?: ErrorOptions) {
    super(`port ${port} is taken`, options);
  }
}

/** Branded, but a mistake of the caller: no mark. */
class DisposedError extends Error {
  override readonly name = 'DisposedError';
  static {
    errors.brand(this, 'DisposedError');
  }
  constructor() {
    super('the store is closed');
  }
}

void test('an error of a class branded with brandOperational is operational, with its message', () => {
  const error = new KeyMissingError('STORE_KEY is not set');

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: 'STORE_KEY is not set',
  });
});

void test('an error of a class branded with brand is unexpected, with its stack text', () => {
  const error = new DisposedError();

  assert.deepEqual(report(error), { kind: 'unexpected', stack: error.stack });
});

void test('the messages of the wrappers join from the outside in, down to the marked error', () => {
  const marked = new KeyMissingError('STORE_KEY is not set');
  const inner = new Error('cannot open the store', { cause: marked });
  const outer = new Error('the stage "load" failed', { cause: inner });

  assert.deepEqual(report(outer), {
    kind: 'operational',
    message:
      'the stage "load" failed: cannot open the store: STORE_KEY is not set',
  });
});

void test('a TypeError that wraps a marked error is operational, and its own message prints', () => {
  const error = new TypeError('x is undefined', {
    cause: new KeyMissingError('STORE_KEY is not set'),
  });

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: 'x is undefined: STORE_KEY is not set',
  });
});

void test('the first marked error from the outside ends the message: its own cause does not print', () => {
  const error = new KeyMissingError('STORE_KEY is not set', {
    cause: new PortTakenError(80, {
      cause: new TypeError('x is undefined'),
    }),
  });

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: 'STORE_KEY is not set',
  });
});

void test('a wrapper with an empty message adds nothing to the line', () => {
  const error = new Error('', {
    cause: new KeyMissingError('STORE_KEY is not set'),
  });

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: 'STORE_KEY is not set',
  });
});

void test('an AggregateError whose every member is operational is operational, with a line for each member', () => {
  const error = new Error('the stage "load" failed', {
    cause: new AggregateError(
      [
        new KeyMissingError('STORE_KEY is not set'),
        new Error('cannot listen', {
          cause: new PortTakenError(80),
        }),
      ],
      'two checks failed',
    ),
  });

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: [
      'the stage "load" failed: two checks failed',
      'STORE_KEY is not set',
      'cannot listen: port 80 is taken',
    ].join('\n'),
  });
});

void test('an AggregateError that holds one bug is unexpected, and the stack of each member prints', () => {
  const marked = new KeyMissingError('STORE_KEY is not set');
  const bug = new TypeError('x is undefined');
  const error = new AggregateError([marked, bug], 'two checks failed');

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: [error.stack, marked.stack, bug.stack].join('\nCaused by: '),
  });
});

void test('a marked subclass of AggregateError decides for itself: its members are not read', () => {
  class ChecksFailedError extends AggregateError {
    override readonly name = 'ChecksFailedError';
    static {
      errors.brandOperational(this, 'ChecksFailedError');
    }
    constructor(errors: readonly Error[]) {
      super(errors, 'one check failed');
    }
  }
  const error = new ChecksFailedError([new TypeError('x is undefined')]);

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: 'one check failed',
  });
});

void test('an AggregateError with no members is unexpected', () => {
  const error = new AggregateError([], 'no check ran');

  assert.deepEqual(report(error), { kind: 'unexpected', stack: error.stack });
});

void test('the cause of an AggregateError does not decide: with a bug among its members it is unexpected', () => {
  const bug = new TypeError('x is undefined');
  const cause = new KeyMissingError('STORE_KEY is not set');
  const error = new AggregateError([bug], 'a check failed', { cause });

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: [error.stack, bug.stack, cause.stack].join('\nCaused by: '),
  });
});

void test('a marked error that two members share is no cycle: both members are operational', () => {
  const shared = new KeyMissingError('STORE_KEY is not set');
  const error = new AggregateError(
    [
      new Error('load', { cause: shared }),
      new Error('save', { cause: shared }),
    ],
    'two stages failed',
  );

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: [
      'two stages failed',
      'load: STORE_KEY is not set',
      'save: STORE_KEY is not set',
    ].join('\n'),
  });
});

void test('a SuppressedError is operational only when the error and the suppressed error both are', () => {
  const marked = new KeyMissingError('STORE_KEY is not set');
  const closing = new PortTakenError(80);
  const bug = new TypeError('x is undefined');

  assert.deepEqual(
    report(new SuppressedError(closing, marked, 'the close failed too')),
    {
      kind: 'operational',
      message: [
        'the close failed too',
        'port 80 is taken',
        'STORE_KEY is not set',
      ].join('\n'),
    },
  );
  assert.equal(report(new SuppressedError(closing, bug)).kind, 'unexpected');
  assert.equal(report(new SuppressedError(bug, marked)).kind, 'unexpected');
});

void test('no field of an unexpected error or of its cause prints', () => {
  const cause = Object.assign(new Error('the call failed'), {
    responseHeaders: { authorization: 'planted-header' },
  });
  const error = Object.assign(new TypeError('x is undefined', { cause }), {
    requestBodyValues: { prompt: 'planted-body' },
  });

  const reported = report(error);

  assert.deepEqual(reported, {
    kind: 'unexpected',
    stack: [error.stack, cause.stack].join('\nCaused by: '),
  });
  assert.doesNotMatch(
    JSON.stringify(reported),
    /planted|requestBodyValues|responseHeaders/,
  );
});

void test('no field of an operational error prints', () => {
  const error = Object.assign(new KeyMissingError('STORE_KEY is not set'), {
    requestBodyValues: { prompt: 'planted-body' },
  });

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: 'STORE_KEY is not set',
  });
});

const plantedValues: readonly {
  readonly type: string;
  readonly value: unknown;
}[] = [
  { type: 'string', value: 'planted' },
  { type: 'symbol', value: Symbol('planted') },
  { type: 'object', value: { body: 'planted' } },
  { type: 'null', value: null },
];

void test.each(plantedValues, ({ type, value }) =>
  test(`a cause or a member of type ${type} that is no error prints its type and not its contents`, () => {
    const wrapper = new Error('bad response', { cause: value });
    const group = new AggregateError([value], 'a check failed');
    const below = `a value of type ${type}`;

    assert.deepEqual(report(wrapper), {
      kind: 'unexpected',
      stack: [wrapper.stack, below].join('\nCaused by: '),
    });
    assert.deepEqual(report(group), {
      kind: 'unexpected',
      stack: [group.stack, below].join('\nCaused by: '),
    });
  }),
);

void test('a message prints as it was written, with its newlines: the class that writes it keeps it safe', () => {
  const error = new KeyMissingError('the key "a\nb" is refused');

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: 'the key "a\nb" is refused',
  });
});

const revoked = Proxy.revocable({}, {});
revoked.revoke();

const thrownValues: readonly {
  readonly what: string;
  readonly thrown: unknown;
  readonly stack: string;
}[] = [
  {
    what: 'plain object prints its type and not its contents',
    thrown: { message: 'planted', requestBodyValues: 'planted' },
    stack: 'Thrown: a value of type object',
  },
  {
    what: 'function prints its type',
    thrown: () => 'planted',
    stack: 'Thrown: a value of type function',
  },
  {
    what: 'revoked proxy prints its type',
    thrown: revoked.proxy,
    stack: 'Thrown: a value of type object',
  },
  { what: 'string prints', thrown: 'boom', stack: 'Thrown: boom' },
  { what: 'number prints', thrown: 42, stack: 'Thrown: 42' },
  { what: 'boolean prints', thrown: true, stack: 'Thrown: true' },
  {
    what: 'bigint prints, with no "n"',
    thrown: 10n,
    stack: 'Thrown: 10',
  },
  { what: 'null prints', thrown: null, stack: 'Thrown: null' },
  { what: 'undefined prints', thrown: undefined, stack: 'Thrown: undefined' },
  { what: 'symbol prints', thrown: Symbol('q'), stack: 'Thrown: Symbol(q)' },
];

void test.each(thrownValues, ({ what, thrown, stack }) =>
  test(`a thrown ${what}, and is unexpected`, () => {
    assert.deepEqual(report(thrown), { kind: 'unexpected', stack });
  }),
);

void test('an object that only borrows the prototype of a marked class is unexpected: it is no real error', () => {
  const borrowed: unknown = Object.create(KeyMissingError.prototype);

  assert.deepEqual(report(borrowed), {
    kind: 'unexpected',
    stack: 'Thrown: a value of type object',
  });
});

void test('a marked error whose message throws when it is read is unexpected, and report does not throw: its name prints', () => {
  const error = new KeyMissingError('STORE_KEY is not set');
  Object.defineProperty(error, 'message', {
    get() {
      throw new Error('the getter failed');
    },
  });

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: 'KeyMissingError\n    (no readable stack)',
  });
});

void test('an error whose stack, cause and members throw when they are read is unexpected, and report does not throw', () => {
  const error = new AggregateError([new KeyMissingError('no key')], 'failed');
  for (const field of ['stack', 'cause', 'errors']) {
    Object.defineProperty(error, field, {
      get() {
        throw new Error('the getter failed');
      },
    });
  }

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: 'AggregateError: failed\n    (no readable stack)',
  });
});

void test('a cycle of causes ends: each error prints once', () => {
  const first = new Error('first');
  const second = new Error('second', { cause: first });
  first.cause = second;

  assert.deepEqual(report(first), {
    kind: 'unexpected',
    stack: [
      first.stack,
      second.stack,
      'errors printed above, from "Error: first"',
    ].join('\nCaused by: '),
  });
});

void test('an AggregateError that holds itself is unexpected', () => {
  const error = new AggregateError([], 'failed');
  error.errors.push(new KeyMissingError('STORE_KEY is not set'), error);

  assert.equal(report(error).kind, 'unexpected');
});

void test('a cycle through a member and its cause is unexpected, and each error prints once', () => {
  const group = new AggregateError([], 'two checks failed');
  const member = new Error('a check failed', { cause: group });
  const marked = new KeyMissingError('STORE_KEY is not set');
  group.errors.push(marked, member);

  assert.deepEqual(report(group), {
    kind: 'unexpected',
    stack: [
      group.stack,
      marked.stack,
      member.stack,
      'errors printed above, from "AggregateError: two checks failed"',
    ].join('\nCaused by: '),
  });
});

void test('an AggregateError that two members share prints its members once', () => {
  const shared = new AggregateError(
    [new KeyMissingError('STORE_KEY is not set')],
    'a check failed',
  );
  const error = new AggregateError(
    [
      new Error('load', { cause: shared }),
      new Error('save', { cause: shared }),
    ],
    'two stages failed',
  );

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: [
      'two stages failed',
      'load: a check failed',
      'STORE_KEY is not set',
      'save: errors printed above, from "a check failed"',
    ].join('\n'),
  });
});

void test('two groups with no message, one of them shared: the back-reference says which one by its first line', () => {
  const shared = new AggregateError([new KeyMissingError('no key')]);
  const other = new AggregateError([new PortTakenError(80)]);
  const error = new AggregateError([
    new Error('load', { cause: shared }),
    new Error('listen', { cause: other }),
    new Error('save', { cause: shared }),
  ]);

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: [
      'load',
      'no key',
      'listen',
      'port 80 is taken',
      'save: errors printed above, from "no key"',
    ].join('\n'),
  });
});

void test('10000 failures that each have the previous one as their cause print once each, up to the limit', () => {
  const failures: Error[] = [];
  let cause: Error = new KeyMissingError('the key is refused');
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    cause = new Error(`attempt ${attempt} failed`, { cause });
    failures.push(cause);
  }

  const reported = report(new AggregateError(failures, 'every attempt failed'));

  assert.equal(reported.kind, 'operational');
  assert.deepEqual(reported.message.split('\n').slice(0, 4), [
    'every attempt failed',
    'attempt 0 failed: the key is refused',
    'attempt 1 failed: errors printed above, from "attempt 0 failed"',
    'attempt 2 failed: errors printed above, from "attempt 1 failed"',
  ]);
  assert.deepEqual(reported.message.split('\n').slice(-2), [
    '... 9950 more left out',
    'attempt 9999 failed',
  ]);
});

void test('a chain deeper than the limit prints its outer errors, how many it left out, and its innermost error', () => {
  const chain = (innermost: Error) => {
    let error = innermost;
    for (let depth = 5000; depth > 0; depth -= 1) {
      error = new Error(`step ${depth}`, { cause: error });
    }
    return error;
  };
  const outer = Array.from({ length: 11 }, (_, index) => `step ${index + 1}`);
  const bug = new TypeError('x is undefined');

  const marked = report(chain(new KeyMissingError('no key')));
  const unexpected = report(chain(bug));

  assert.deepEqual(marked, {
    kind: 'operational',
    message: [outer.join(': '), '... 4989 more left out', 'no key'].join('\n'),
  });
  assert.equal(unexpected.kind, 'unexpected');
  assert.ok(
    unexpected.stack.endsWith(
      ['', '... 4989 more left out', `Caused by: ${String(bug.stack)}`].join(
        '\n',
      ),
    ),
  );
});

void test('a back-reference to an error that the limits left out says so, and names it', () => {
  const steps: Error[] = [];
  let cause: Error = new KeyMissingError('no key');
  for (let depth = 12; depth > 0; depth -= 1) {
    cause = new Error(`step ${depth}`, { cause });
    steps.unshift(cause);
  }
  const again = new Error('again', { cause: steps.at(10) });

  const reported = report(new AggregateError([cause, again], 'failed'));

  assert.deepEqual(reported, {
    kind: 'operational',
    message: [
      'failed',
      Array.from({ length: 10 }, (_, index) => `step ${index + 1}`).join(': '),
      '... 2 more left out',
      'no key',
      'again: errors left out above, from "step 11"',
    ].join('\n'),
  });
});

void test('an AggregateError of 1000000 marked members is operational: the limits do not decide', () => {
  const members = Array.from(
    { length: 1_000_000 },
    (_, index) => new KeyMissingError(`no key ${index}`),
  );
  const oneBug = new AggregateError([...members, new TypeError('x')], 'failed');

  const reported = report(new AggregateError(members, 'failed'));

  assert.equal(reported.kind, 'operational');
  const lines = reported.message.split('\n');
  assert.equal(lines.length, 101);
  assert.deepEqual(lines.slice(0, 2), ['failed', 'no key 0']);
  assert.deepEqual(lines.slice(-3), [
    'no key 97',
    '... 999901 more left out',
    'no key 999999',
  ]);
  assert.equal(report(oneBug).kind, 'unexpected');
});

void test('texts too long for one string are cut in their middle, and report does not throw', () => {
  const body = 'x'.repeat(10_000_000);
  const error = new AggregateError(
    Array.from({ length: 99 }, () => new KeyMissingError(`<${body}>`)),
  );
  const half = 'x'.repeat(4999);

  const reported = report(error);

  assert.equal(reported.kind, 'operational');
  assert.ok(
    reported.message.startsWith(
      `<${half}\n... 9990002 more characters ...\n${half}>\n<`,
    ),
  );
  assert.ok(reported.message.length <= 1_010_000);
});

const nullPrototype: unknown = Object.create(null);

const stackValues: readonly {
  readonly what: string;
  readonly descriptor: PropertyDescriptor;
}[] = [
  { what: 'an array', descriptor: { value: ['planted'] } },
  { what: 'a symbol', descriptor: { value: Symbol('planted') } },
  { what: 'a null-prototype object', descriptor: { value: nullPrototype } },
  { what: 'undefined', descriptor: { value: undefined } },
  { what: 'an empty string', descriptor: { value: '' } },
  {
    what: 'a getter that throws an error with a field',
    descriptor: {
      get() {
        throw Object.assign(new Error('planted'), { body: 'planted' });
      },
    },
  },
];

void test.each(stackValues, ({ what, descriptor }) =>
  test(`an error whose stack is ${what} prints its name and its message`, () => {
    const error = new TypeError('x is undefined');
    Object.defineProperty(error, 'stack', descriptor);

    assert.deepEqual(report(error), {
      kind: 'unexpected',
      stack: 'TypeError: x is undefined\n    (no readable stack)',
    });
  }),
);

void test('an error whose stack is deleted, with no readable name or message, prints as an Error', () => {
  const error = new Error('x');
  Reflect.deleteProperty(error, 'stack');
  Object.defineProperty(error, 'name', { value: ['planted'] });
  Object.defineProperty(error, 'message', { value: { body: 'planted' } });

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: 'Error\n    (no readable stack)',
  });
});

void test('a refused connection prints the members of its AggregateError, which has no message, and no code', () => {
  const refused = Object.assign(
    new Error('connect ECONNREFUSED 127.0.0.1:59999'),
    { code: 'planted' },
  );
  const group = Object.assign(new AggregateError([refused], ''), {
    code: 'planted',
  });
  const error = new TypeError('fetch failed', { cause: group });

  const reported = report(error);

  assert.deepEqual(reported, {
    kind: 'unexpected',
    stack: [error.stack, group.stack, refused.stack].join('\nCaused by: '),
  });
  assert.match(reported.stack, /connect ECONNREFUSED 127\.0\.0\.1:59999/);
  assert.doesNotMatch(reported.stack, /planted/);
});

void test('an error that is its own cause ends with a back-reference', () => {
  const error = new Error('cyc');
  error.cause = error;

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: [error.stack, 'errors printed above, from "Error: cyc"'].join(
      '\nCaused by: ',
    ),
  });
});

void test('a cause that is a getter is not read, so an error that makes a new cause at each read ends', () => {
  class EndlessError extends Error {
    constructor() {
      super('endless');
      Object.defineProperty(this, 'cause', { get: () => new EndlessError() });
    }
  }
  const error = new EndlessError();

  assert.deepEqual(report(error), { kind: 'unexpected', stack: error.stack });
});

void test('an AggregateError whose errors is a revoked proxy is unexpected, and report does not throw', () => {
  const { proxy, revoke } = Proxy.revocable<unknown[]>([], {});
  const error = Object.assign(new AggregateError([], 'failed'), {
    errors: proxy,
  });
  revoke();

  assert.deepEqual(report(error), { kind: 'unexpected', stack: error.stack });
});

void test('a chain of 100000 causes does not overflow the call stack', () => {
  const chain = (innermost: Error) => {
    let error = innermost;
    for (let depth = 0; depth < 100_000; depth += 1) {
      error = new Error('', { cause: error });
    }
    return error;
  };

  assert.deepEqual(report(chain(new KeyMissingError('STORE_KEY is not set'))), {
    kind: 'operational',
    message: 'STORE_KEY is not set',
  });
  assert.equal(report(chain(new TypeError('x'))).kind, 'unexpected');
});

void test('100000 disposers that each throw nest their SuppressedErrors without overflowing the call stack', () => {
  const close = (failure: () => Error): unknown => {
    try {
      using stack = new DisposableStack();
      for (let count = 0; count < 100_000; count += 1) {
        stack.defer(() => {
          throw failure();
        });
      }
    } catch (error) {
      return error;
    }
    return undefined;
  };

  const marked = report(close(() => new KeyMissingError('no key')));
  const bug = report(close(() => new TypeError('x is undefined')));

  assert.equal(marked.kind, 'operational');
  assert.equal(bug.kind, 'unexpected');
});

void test('100000 nested AggregateErrors do not overflow the call stack', () => {
  const nest = (innermost: Error) => {
    let error = innermost;
    for (let depth = 0; depth < 100_000; depth += 1) {
      error = new AggregateError([error]);
    }
    return error;
  };

  assert.deepEqual(report(nest(new KeyMissingError('STORE_KEY is not set'))), {
    kind: 'operational',
    message: 'STORE_KEY is not set',
  });
  assert.equal(report(nest(new TypeError('x'))).kind, 'unexpected');
});

void test('a structured clone of a marked error is unexpected: the clone has no class, so no mark', () => {
  const clone: unknown = structuredClone(
    new KeyMissingError('STORE_KEY is not set'),
  );

  assert.equal(report(clone).kind, 'unexpected');
});

void test('a subclass with no brand of its own inherits the mark', () => {
  class HostKeyMissingError extends KeyMissingError {}

  assert.deepEqual(report(new HostKeyMissingError('HOST_KEY is not set')), {
    kind: 'operational',
    message: 'HOST_KEY is not set',
  });
});

void test('the mark of a leaf does not reach its family or a sibling', () => {
  abstract class StoreError extends Error {
    abstract override readonly name: 'OfflineError' | 'CorruptError';
    static {
      errors.brandFamily(this, 'StoreError');
    }
  }
  class OfflineError extends StoreError {
    override readonly name = 'OfflineError';
    static {
      errors.brandOperational(this, 'OfflineError');
    }
    constructor() {
      super('the server is down');
    }
  }
  class CorruptError extends StoreError {
    override readonly name = 'CorruptError';
    static {
      errors.brand(this, 'CorruptError');
    }
    constructor() {
      super('bad page');
    }
  }

  const offline = new OfflineError();

  assert.ok(offline instanceof StoreError);
  assert.equal(report(offline).kind, 'operational');
  assert.equal(report(new CorruptError()).kind, 'unexpected');
});

void test('a class branded with brandOperational keeps its native base and is recognized by instanceof, as with brand', () => {
  const error: unknown = new PortTakenError(80);

  assert.ok(error instanceof RangeError);
  assert.ok(error instanceof PortTakenError);
  assert.equal(Object.getPrototypeOf(PortTakenError), RangeError);
  assert.equal(new RangeError() instanceof PortTakenError, false);
});

void test('the mark is Symbol.for of one global name, and cannot be redefined or deleted', () => {
  assert.deepEqual(
    Object.getOwnPropertyDescriptor(
      KeyMissingError.prototype,
      Symbol.for('@zukhruf/errors/operational'),
    ),
    { value: true, writable: false, enumerable: false, configurable: false },
  );
});

/** `size` members with the messages m0, m1, …: marked errors, and `others` at their positions. */
function membersWith(
  size: number,
  others: Readonly<Record<number, unknown>>,
): unknown[] {
  return Array.from({ length: size }, (_, index) =>
    index in others ? others[index] : new KeyMissingError(`m${index}`),
  );
}

/** The first line of each error of a stack text, and the package's own notes. */
function titles(reported: ErrorReport): string[] {
  assert.equal(reported.kind, 'unexpected');
  return reported.stack.split('\n').filter((line) => !line.startsWith('    '));
}

void test('1000 marked errors and one bug at any position: the bug prints', () => {
  const marked = membersWith(1000, {});
  const bug = new TypeError('the bug');

  const missing = Array.from({ length: 1001 }, (_, at) => at).filter((at) => {
    const reported = report(new AggregateError(marked.toSpliced(at, 0, bug)));
    return !titles(reported).includes('Caused by: TypeError: the bug');
  });

  assert.deepEqual(missing, []);
});

void test('where errors are left out, the first unexpected one and the last one print, and a line says how many of the others are unexpected', () => {
  const bugs = Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [
      150 + index,
      new TypeError(`bug ${index}`),
    ]),
  );

  const reported = report(new AggregateError(membersWith(200, bugs), 'failed'));

  assert.deepEqual(titles(reported).slice(96), [
    'Caused by: KeyMissingError: m95',
    'Caused by: KeyMissingError: m96',
    '... 53 more left out',
    'Caused by: TypeError: bug 0',
    '... 48 more left out, 9 of them unexpected',
    'Caused by: KeyMissingError: m199',
  ]);
});

void test('a member that is no error and makes the group unexpected prints its type where errors are left out', () => {
  const reported = report(
    new AggregateError(
      membersWith(200, { 150: 'planted', 160: null }),
      'failed',
    ),
  );

  assert.deepEqual(titles(reported).slice(98), [
    '... 53 more left out',
    'Caused by: a value of type string',
    '... 48 more left out, 1 of them unexpected',
    'Caused by: KeyMissingError: m199',
  ]);
});

void test('an error below a marked one is not counted as unexpected: the mark answers for it', () => {
  const members = Array.from(
    { length: 100 },
    (_, index) =>
      new KeyMissingError(`m${index}`, { cause: new Error(`raw ${index}`) }),
  );

  const reported = report(
    new AggregateError([new TypeError('the bug'), ...members], 'failed'),
  );

  assert.deepEqual(titles(reported).slice(-2), [
    '... 103 more left out',
    'Caused by: Error: raw 99',
  ]);
});

void test('a bug below the depth limit prints, also when it is not the last error there', () => {
  let error: Error = new AggregateError(
    [new TypeError('the bug'), new KeyMissingError('no key')],
    'group',
  );
  for (let depth = 11; depth > 0; depth -= 1) {
    error = new Error(`step ${depth}`, { cause: error });
  }

  assert.deepEqual(titles(report(error)).slice(-4), [
    'Caused by: Error: step 11',
    '... 1 more left out',
    'Caused by: TypeError: the bug',
    'Caused by: KeyMissingError: no key',
  ]);
});

void test('more bugs than places: 100 errors print, and the last line counts the bugs left out', () => {
  let error: Error = new AggregateError(
    Array.from({ length: 500 }, (_, index) => new TypeError(`bug ${index}`)),
    'group',
  );
  for (let depth = 10; depth > 0; depth -= 1) {
    error = new Error(`step ${depth}`, { cause: error });
  }

  const lines = titles(report(error));

  assert.equal(lines.length, 101);
  assert.deepEqual(lines.slice(-3), [
    'Caused by: TypeError: bug 87',
    '... 411 more left out, 411 of them unexpected',
    'Caused by: TypeError: bug 499',
  ]);
});

/** What the `error` event of a worker gives for an error that `code` does not catch. */
async function uncaughtInWorker(code: string): Promise<unknown> {
  await using worker = new Worker(code, { eval: true });
  const values: unknown[] = await once(worker, 'error');
  return values.at(0);
}

void test('an uncaught error of a worker thread, which is no real error, prints its name, message, stack and cause', async () => {
  const error = await uncaughtInWorker(
    `throw new TypeError('worker crash', { cause: new RangeError('the reason') })`,
  );

  const reported = report(error);

  assert.equal(Error.isError(error), false);
  assert.equal(reported.kind, 'unexpected');
  assert.match(
    reported.stack,
    /^TypeError: worker crash\n {4}at .*\nCaused by: RangeError: the reason\n {4}at /ms,
  );
});

void test('an uncaught AggregateError of a worker thread prints its members, also as a cause', async () => {
  const cause = await uncaughtInWorker(
    `throw new AggregateError([new Error('member 1')], 'worker group')`,
  );

  const reported = report(new Error('the stage failed', { cause }));

  assert.equal(reported.kind, 'unexpected');
  assert.match(reported.stack, /^Error: the stage failed\n/);
  assert.match(reported.stack, /^AggregateError: worker group\n/m);
  assert.match(reported.stack, /^Caused by: Error: member 1\n/m);
});

void test('an error of another vm context prints its stack text and the one of its cause', () => {
  const error: unknown = runInNewContext(
    `new TypeError('x is undefined', { cause: new RangeError('the reason') })`,
  );

  const lines = titles(report(error));

  assert.notEqual(Object.getPrototypeOf(error), TypeError.prototype);
  assert.deepEqual(lines, [
    'TypeError: x is undefined',
    'Caused by: RangeError: the reason',
  ]);
});

void test('a structured clone prints its stack text and the one of its cause', () => {
  const cause = new RangeError('the reason');
  const error = new TypeError('x is undefined', { cause });

  assert.deepEqual(report(structuredClone(error)), {
    kind: 'unexpected',
    stack: [error.stack, cause.stack].join('\nCaused by: '),
  });
});

void test('an object with a stack text that inherits from a marked class is operational: its class carries the mark', () => {
  const error: unknown = Object.create(KeyMissingError.prototype, {
    message: { value: 'no key' },
    stack: { value: 'KeyMissingError: no key\n    at somewhere' },
  });

  assert.deepEqual(report(error), { kind: 'operational', message: 'no key' });
});

void test('a proxy of an error whose traps throw does not make report throw', () => {
  const fail = () => {
    throw new Error('the trap failed');
  };
  const target = new TypeError('x is undefined');
  Object.defineProperty(target, 'stack', { value: 'TypeError: x\n    at y' });
  const noPrototype = new Proxy(target, { getPrototypeOf: fail });
  const noFields = new Proxy(target, { getOwnPropertyDescriptor: fail });

  assert.deepEqual(report(noPrototype), {
    kind: 'unexpected',
    stack: 'Thrown: a value of type object',
  });
  assert.deepEqual(report(noFields), {
    kind: 'unexpected',
    stack: 'TypeError: x\n    at y',
  });
});

void test('an AggregateError of another realm prints its members, which do not decide', () => {
  const error: unknown = runInNewContext(
    `new AggregateError([new Error('the reason')], 'group')`,
  );
  const marked: unknown = runInNewContext(
    'new AggregateError([marked], "group")',
    { marked: new KeyMissingError('no key') },
  );

  assert.deepEqual(titles(report(error)), [
    'AggregateError: group',
    'Caused by: Error: the reason',
  ]);
  assert.deepEqual(titles(report(marked)), [
    'AggregateError: group',
    'Caused by: KeyMissingError: no key',
  ]);
});

void test('of the errors field of an error of another class, only the errors print', () => {
  const member = new RangeError('the reason');
  const error = Object.assign(new Error('the build failed'), {
    errors: ['planted', { body: 'planted' }, member],
  });

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: [error.stack, member.stack].join('\nCaused by: '),
  });
});

const linkFields = ['cause', 'errors', 'error', 'suppressed'] as const;

void test.each(linkFields, (field) =>
  test(`a getter for ${field} is not called`, () => {
    const makers = {
      cause: () => new Error('failed'),
      errors: () => new AggregateError([], 'failed'),
      error: () => new SuppressedError(new KeyMissingError('a'), undefined),
      suppressed: () =>
        new SuppressedError(undefined, new KeyMissingError('a')),
    };
    const error = makers[field]();
    let calls = 0;
    Object.defineProperty(error, field, {
      get() {
        calls += 1;
        return new KeyMissingError('no key');
      },
    });

    assert.equal(report(error).kind, 'unexpected');
    assert.equal(calls, 0);
  }),
);

void test('a long stack text keeps its message and its last frame, and says on a line of its own how much is cut', () => {
  const error = new TypeError('x is undefined');
  const frame = '\n    at step (file:///app/step.ts:1:1)';
  const last = '\n    at main (file:///app/main.ts:1:1)';
  error.stack = `TypeError: x is undefined${frame.repeat(1000)}${last}`;
  const more = error.stack.length - 10_000;

  const reported = report(error);

  assert.equal(reported.kind, 'unexpected');
  assert.ok(reported.stack.startsWith(`TypeError: x is undefined${frame}`));
  assert.ok(reported.stack.endsWith(`${frame}${last}`));
  assert.ok(reported.stack.includes(`\n... ${more} more characters ...\n`));
  assert.equal(
    reported.stack.length,
    10_000 + `\n... ${more} more characters ...\n`.length,
  );
});

void test('an error with no readable stack and a message of 1000000 characters keeps both ends, and one line gives the true count of what is cut', () => {
  const error = new TypeError(`<${'x'.repeat(999_998)}>`);
  error.stack = '';

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: [
      `TypeError: <${'x'.repeat(4988)}`,
      '... 990035 more characters ...',
      `${'x'.repeat(4975)}>`,
      '    (no readable stack)',
    ].join('\n'),
  });
});

void test('an error with no readable stack, a long name and a long message is cut once: the start of its name and the end of its message print', () => {
  const error = new Error('m'.repeat(1_000_000));
  error.name = 'n'.repeat(20_000);
  error.stack = '';

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: [
      'n'.repeat(5000),
      '... 1010026 more characters ...',
      'm'.repeat(4976),
      '    (no readable stack)',
    ].join('\n'),
  });
});

void test('an error with no readable stack prints whole at 10000 characters, and is cut at one more', () => {
  const whole = new TypeError('x'.repeat(9965));
  whole.stack = '';
  const over = new TypeError('x'.repeat(9966));
  over.stack = '';

  assert.deepEqual(report(whole), {
    kind: 'unexpected',
    stack: `TypeError: ${'x'.repeat(9965)}\n    (no readable stack)`,
  });
  assert.deepEqual(report(over), {
    kind: 'unexpected',
    stack: [
      `TypeError: ${'x'.repeat(4989)}`,
      '... 1 more characters ...',
      'x'.repeat(4976),
      '    (no readable stack)',
    ].join('\n'),
  });
});

void test('an error with no readable stack whose cut splits a surrogate pair at each end prints U+FFFD for each half', () => {
  const error = new TypeError(`${'\u{1F600}'.repeat(10_000)}a`);
  error.stack = '';

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: [
      `TypeError: ${'\u{1F600}'.repeat(2494)}\u{FFFD}`,
      '... 10036 more characters ...',
      `\u{FFFD}${'\u{1F600}'.repeat(2487)}a`,
      '    (no readable stack)',
    ].join('\n'),
  });
});

void test('an error with a message near the longest string of V8, too long to join its name, prints cut, and report does not throw (the test takes about 0.6 GB of memory)', () => {
  const error = new Error('x'.repeat(2 ** 29 - 29));

  assert.deepEqual(report(error), {
    kind: 'unexpected',
    stack: [
      `Error: ${'x'.repeat(4993)}`,
      '... 536860914 more characters ...',
      'x'.repeat(4976),
      '    (no readable stack)',
    ].join('\n'),
  });
});

void test('a marked error that 1000 members share repeats its message, at most to the limit', () => {
  const message = 'x'.repeat(9000);
  const shared = new KeyMissingError(message);

  const reported = report(
    new AggregateError(
      Array.from({ length: 1000 }, () => shared),
      'failed',
    ),
  );

  assert.deepEqual(reported, {
    kind: 'operational',
    message: ['failed', ...Array.from({ length: 98 }, () => message)].join(
      '\n',
    ),
  });
});

void test('a shared wrapper with no message, of a group whose first member has none, is named by the next member', () => {
  const shared = new Error('', {
    cause: new AggregateError([
      new KeyMissingError(''),
      new KeyMissingError('no key'),
    ]),
  });
  const error = new AggregateError([
    new Error('load', { cause: shared }),
    new Error('save', { cause: shared }),
  ]);

  assert.deepEqual(report(error), {
    kind: 'operational',
    message: [
      'load',
      'no key',
      'save: errors printed above, from "no key"',
    ].join('\n'),
  });
});

void test('a text that is cut inside a surrogate pair stays well formed', () => {
  const wrapper = new Error(`${'x'.repeat(79)}${'\u{1F600}'.repeat(2)}`, {
    cause: new KeyMissingError(`a${'\u{1F600}'.repeat(10_000)}a`),
  });

  const reported = report(new AggregateError([wrapper, wrapper]));

  assert.equal(reported.kind, 'operational');
  assert.match(reported.message, /more characters/);
  assert.match(
    reported.message,
    /errors printed above, from "x{79}\u{FFFD}\.\.\."$/u,
  );
  assert.ok(reported.message.isWellFormed());
});

/** Made up, in the shape that a provider gives. */
const apiKey = `sk-proj-${'F'.repeat(24)}`;
const keyRefused = `Incorrect API key provided: ${apiKey}.`;

function withNoStack(error: Error): Error {
  error.stack = '';
  return error;
}

void test.each(
  [
    { where: 'the message', times: 1, thrown: () => new Error(keyRefused) },
    {
      where: 'the message of a cause',
      times: 1,
      thrown: () => new Error('load', { cause: new Error(keyRefused) }),
    },
    {
      where: 'the message of each member of an AggregateError',
      times: 2,
      thrown: () =>
        new AggregateError([new Error(keyRefused), new TypeError(keyRefused)]),
    },
    {
      where: 'both errors of a SuppressedError',
      times: 2,
      thrown: () =>
        new SuppressedError(new Error(keyRefused), new TypeError(keyRefused)),
    },
    {
      where: 'an error in the errors array of another class',
      times: 1,
      thrown: () =>
        Object.assign(new Error('load'), { errors: [new Error(keyRefused)] }),
    },
    {
      where: 'an error that prints and that a back-reference names',
      times: 2,
      thrown: () => {
        const shared = new Error(keyRefused);
        return new AggregateError([shared, shared]);
      },
    },
    {
      where: 'the message of an error with no readable stack',
      times: 1,
      thrown: () => withNoStack(new Error(keyRefused)),
    },
    {
      where: 'the name of an error with no readable stack',
      times: 1,
      thrown: () =>
        withNoStack(Object.assign(new Error('refused'), { name: apiKey })),
    },
    { where: 'a thrown string', times: 1, thrown: () => keyRefused },
  ],
  ({ where, times, thrown }) =>
    test(`a key in ${where} prints as [redacted] in the stack text`, () => {
      const reported = report(thrown());

      assert.equal(reported.kind, 'unexpected');
      assert.equal(reported.stack.includes(apiKey), false, reported.stack);
      assert.equal(reported.stack.split('[redacted]').length - 1, times);
    }),
);

void test('a key after a newline that quote escaped, in the message of a cause, prints as [redacted]', () => {
  const cause = new Error(`${quote(`\n${apiKey}`)} is no header value`);

  const reported = report(new Error('cannot load', { cause }));

  assert.equal(reported.kind, 'unexpected');
  assert.equal(reported.stack.includes(apiKey), false, reported.stack);
  assert.ok(reported.stack.includes(String.raw`"\n[redacted]" is no header`));
});

void test('a key in the message of a marked error, and of its wrapper, prints as [redacted]', () => {
  const error = new Error(`cannot load with ${apiKey}`, {
    cause: new KeyMissingError(keyRefused),
  });

  assert.deepEqual(report(error), {
    kind: 'operational',
    message:
      'cannot load with [redacted]: Incorrect API key provided: [redacted].',
  });
});

void test.each(
  [
    { length: 10_000, note: '' },
    { length: 10_001, note: '\n... 1 more characters ...\n' },
  ],
  ({ length, note }) =>
    test(`a key at the start of a message of ${length} characters prints as [redacted]`, () => {
      const message = `${apiKey} `.padEnd(length, 'x');
      const restOfHalf = 'x'.repeat(5000 - `${apiKey} `.length);

      assert.deepEqual(report(new KeyMissingError(message)), {
        kind: 'operational',
        message: `[redacted] ${restOfHalf}${note}${'x'.repeat(5000)}`,
      });
    }),
);

void test.each(
  [
    { side: 'start', startOf: (place: number) => place },
    { side: 'end', startOf: (place: number) => 15_000 - place },
  ],
  ({ side, startOf }) =>
    test(`no part of a key prints at any of 201 places around 5000 characters from the ${side} of a message that is cut`, () => {
      const places = Array.from({ length: 201 }, (_, index) => 4900 + index);

      const leaking = places.filter((place) => {
        const message = `${' '.repeat(startOf(place))}${apiKey}`.padEnd(15_000);
        const reported = report(new KeyMissingError(message));
        assert.equal(reported.kind, 'operational');
        const rest = reported.message
          .replaceAll('[redacted]', '')
          .replace('... 5000 more characters ...', '');
        return rest.trim() !== '';
      });

      assert.deepEqual(leaking, []);
    }),
);

void test.each(
  [
    {
      where: 'starts on the last character before the cut',
      start: 4999,
      first: `${' '.repeat(4999)}[redacted]`,
      last: ' '.repeat(5000),
    },
    {
      where: 'starts on the first character of the cut',
      start: 5000,
      first: ' '.repeat(5000),
      last: ' '.repeat(5000),
    },
    {
      where: 'ends on the last character of the cut',
      start: 10_000 - apiKey.length,
      first: ' '.repeat(5000),
      last: ' '.repeat(5000),
    },
    {
      where: 'ends on the first character after the cut',
      start: 10_001 - apiKey.length,
      first: ' '.repeat(5000),
      last: `[redacted]${' '.repeat(4999)}`,
    },
  ],
  ({ where, start, first, last }) =>
    test(`a key that ${where} changes no other character`, () => {
      const message = `${' '.repeat(start)}${apiKey}`.padEnd(15_000);

      assert.deepEqual(report(new KeyMissingError(message)), {
        kind: 'operational',
        message: `${first}\n... 5000 more characters ...\n${last}`,
      });
    }),
);

void test('a text with no key prints as it was written, also with a hash, an id, base64 and a long name', () => {
  const hex = '0f3a9c1b';
  const message = [
    `commit ${hex.repeat(5)}`,
    `sha256:${hex.repeat(8)}`,
    `${hex}-0f3a-4c1b-9c1b-0f3a9c1b0f3a`,
    `sha512-${'Ab3+/f7h'.repeat(11)}==`,
    `/nix/store/${hex.repeat(4)}-node/bin/node`,
    'at new AeadAes256CbcHmac256EncryptionKey (file:///app/key.js:12:3)',
  ].join('\n');
  const error = new Error(message);

  assert.deepEqual(report(error), { kind: 'unexpected', stack: error.stack });
  assert.deepEqual(report(new KeyMissingError(message)), {
    kind: 'operational',
    message,
  });
});
