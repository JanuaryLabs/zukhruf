// `node:test` as each test file of the test target sees it (ADR 0026): the
// tests of a file run at the same time, at most os.availableParallelism() of
// a suite at once. Node's root test of a file takes no concurrency option, so
// each synchronous batch of top-level test() and describe() calls, up to the
// next setImmediate, becomes the children of one suite with that concurrency.
// Nested suites and subtests inherit it. The parent is a suite, not a test, so
// --test-name-pattern still reaches the children; its name is a blank,
// because Node trims the joined names it matches a pattern against.
import { AsyncLocalStorage } from 'node:async_hooks';
import { availableParallelism } from 'node:os';
import * as real from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { type CallSiteObject, getCallSites } from 'node:util';
import { compileFunction } from 'node:vm';

type Declaration = (...args: never[]) => unknown;

const inside = new AsyncLocalStorage<true>();

// Node starts every child of a suite with `concurrency: true` at once: on 4
// CPUs the pool's test file then never ended, and with 4 it ends (#6828). A
// test file keeps `concurrency: true`, which the lint rule no-serial-tests
// asks for, and Node gets the number.
const concurrency = availableParallelism();

const unbounded = (arg: unknown): arg is { concurrency: true } =>
  typeof arg === 'object' &&
  arg !== null &&
  'concurrency' in arg &&
  arg.concurrency === true;

const bound = (args: unknown[]) =>
  args.map((arg) => (unbounded(arg) ? { ...arg, concurrency } : arg));

// The body runs in `inside`, so a test() it calls is not top-level. Node reads
// the body's length to pick the done-callback form.
function enter(args: unknown[]) {
  const at = args.findLastIndex((arg) => typeof arg === 'function');
  const body = args[at];
  if (typeof body !== 'function') return args;
  const entered = function (this: unknown, ...parameters: unknown[]): unknown {
    return inside.run(true, (): unknown =>
      Reflect.apply(body, this, parameters),
    );
  };
  Object.defineProperty(entered, 'length', { value: body.length });
  Object.defineProperty(entered, 'name', { value: body.name });
  return args.with(at, entered);
}

// Node takes the location of a test, which the reporters print and
// --test-rerun-failures keys on, from the frame that calls test(). The call
// goes through a function compiled at the caller's file, line and column, so
// that frame is the test file's, not this module's. A test() that a promise
// job calls, as in `.then(test)`, has no caller frame.
function callFrom(
  site: CallSiteObject | undefined,
  native: Declaration,
  args: unknown[],
): unknown {
  if (site === undefined) return Reflect.apply(native, undefined, args);
  const call = compileFunction(
    `return (\n${' '.repeat(site.columnNumber - 1)}native(...args));`,
    ['native', 'args'],
    { filename: site.scriptName, lineOffset: site.lineNumber - 2 },
  );
  return Reflect.apply(call, undefined, [native, args]);
}

interface Pending {
  site: CallSiteObject | undefined;
  declare: () => unknown;
}

interface Phase {
  add: (pending: Pending) => Promise<void>;
}

// The top-level calls of one turn of the event loop, declared together under
// the blank suite. Node fulfils a test() declared inside a suite at once, so
// a top-level `await test()` waits for the suite of its batch instead.
class Batch implements Phase {
  readonly #declarations: (() => unknown)[] = [];
  readonly #waiting: (() => void)[] = [];

  constructor(site: CallSiteObject | undefined, close: () => void) {
    const declare = async () => {
      await setImmediate();
      close();
      for (const declaration of this.#declarations) {
        inside.run(true, declaration);
      }
    };
    // The suite takes the column after its first test's, inside the name that
    // the test's call starts with, where no other call starts. At one shared
    // location, --test-rerun-failures keys the suite and its first test in
    // the order they are built when it reads a state, and in the order they
    // report when it writes one, so the suite would take the test's pass and
    // skip every test of the file (Node v26.13.1, lib/internal/test_runner/
    // test.js:805-813 and reporter/rerun.js; ADR 0027).
    const own =
      site === undefined
        ? undefined
        : { ...site, columnNumber: site.columnNumber + 1 };
    void Promise.resolve(
      callFrom(own, real.describe, [' ', { concurrency }, declare]),
    ).then(() => {
      for (const resolve of this.#waiting) resolve();
    });
  }

  add({ declare }: Pending) {
    this.#declarations.push(declare);
    const { promise, resolve }: PromiseWithResolvers<void> =
      Promise.withResolvers();
    this.#waiting.push(resolve);
    return promise;
  }
}

class TopLevel implements Phase {
  readonly #between: Phase = {
    add: (pending) => {
      const batch = new Batch(pending.site, () => {
        this.#phase = this.#between;
      });
      this.#phase = batch;
      return batch.add(pending);
    },
  };
  #phase = this.#between;

  add(pending: Pending) {
    return this.#phase.add(pending);
  }
}

const topLevel = new TopLevel();

function declare(native: Declaration) {
  return (...args: unknown[]) => {
    const [, site] = getCallSites(2);
    const entered = enter(bound(args));
    const pending = { site, declare: () => callFrom(site, native, entered) };
    return inside.getStore() ? pending.declare() : topLevel.add(pending);
  };
}

function family(native: typeof real.test | typeof real.describe) {
  return Object.assign(declare(native), {
    skip: declare(native.skip),
    todo: declare(native.todo),
    only: declare(native.only),
    expectFailure: declare(native.expectFailure),
  });
}

export const test = family(real.test);
export const describe = family(real.describe);
export const { skip, todo, only, expectFailure } = test;
export const {
  after,
  afterEach,
  before,
  beforeEach,
  getTestContext,
  mock,
  run,
  snapshot,
  assert,
} = real;
export { describe as suite, test as it };

// `require('node:test')` returns the test function with every export as a
// property.
Object.assign(test, {
  after,
  afterEach,
  before,
  beforeEach,
  getTestContext,
  run,
  describe,
  suite: describe,
  it: test,
  test,
});
for (const key of ['mock', 'snapshot', 'assert'] as const) {
  Object.defineProperty(test, key, { get: () => real[key], enumerable: true });
}
export { test as 'module.exports' };
export default test;
