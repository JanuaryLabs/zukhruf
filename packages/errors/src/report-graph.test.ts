import assert from 'node:assert/strict';

import { test } from '@testrig/parameterized';

import { ErrorScope, report } from './index.ts';

const errors = new ErrorScope('@zukhruf/graph');

class MarkedError extends Error {
  override readonly name = 'MarkedError';
  static {
    errors.brandOperational(this, 'MarkedError');
  }
  constructor(reason: string, options: ErrorOptions = {}) {
    super(reason, options);
  }
}

/** What the README says that no text of `report` passes. */
const maxText = 1_010_000;

/** Numbers of [0, 1) from a seed (mulberry32), so a failing graph can be built again. */
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Node {
  readonly error: Error;
  readonly kind: 'marked' | 'plain' | 'group';
  readonly members: readonly number[];
  readonly cause: number | undefined;
}

interface Graph {
  readonly thrown: Error;
  readonly nodes: readonly Node[];
  /** How many members the graph has, and how many times one was read. */
  readonly links: number;
  readonly reads: () => number;
}

/**
 * `size` errors with the messages e0, e1, …; the first is the one thrown. Each
 * error but the last leads to the next one, so all are below the first. The
 * other links are random: to a later error only, or to any error, which gives
 * cycles. Each error with no link below it is `end`.
 */
function buildGraph(
  seed: number,
  size: number,
  { cycles, end }: { cycles: boolean; end: 'marked' | 'plain' },
): Graph {
  const random = createRandom(seed);
  const pick = (from: number) => from + Math.floor(random() * (size - from));
  let links = 0;
  let reads = 0;
  const nodes = Array.from({ length: size }, (_, index): Node => {
    const message = `e${index}`;
    const linked = { members: [], cause: undefined };
    if (index === size - 1) {
      return end === 'marked'
        ? { error: new MarkedError(message), kind: 'marked', ...linked }
        : { error: new Error(message), kind: 'plain', ...linked };
    }
    const other = () => pick(cycles ? 0 : index + 1);
    if (random() < 0.5) {
      return {
        error: new Error(message),
        kind: 'plain',
        members: [],
        cause: index + 1,
      };
    }
    const members = [
      index + 1,
      ...Array.from({ length: Math.floor(random() * 4) }, other),
    ];
    links += members.length;
    return {
      error: new AggregateError([], message),
      kind: 'group',
      members,
      cause: random() < 0.3 ? other() : undefined,
    };
  });
  const errorAt = (index: number) => nodes.at(index)?.error;
  for (const { error, cause, members } of nodes) {
    if (cause !== undefined) error.cause = errorAt(cause);
    if (error instanceof AggregateError) {
      error.errors = new Proxy(members.map(errorAt), {
        get(target, key) {
          if (typeof key === 'string' && key !== 'length') reads += 1;
          const value: unknown = Reflect.get(target, key);
          return value;
        },
      });
    }
  }
  const thrown = errorAt(0);
  assert.ok(thrown);
  return { thrown, nodes, links, reads: () => reads };
}

/** The rule of ADR 0006 as a least fixed point: slow, and with no walk. */
function isOperational({ nodes }: Graph): boolean {
  const operational = new Set<number>();
  for (let size = -1; size !== operational.size;) {
    size = operational.size;
    for (const [index, { kind, members, cause }] of nodes.entries()) {
      const deciding = kind === 'group' ? members : [cause ?? -1];
      if (kind === 'marked' || deciding.every((link) => operational.has(link)))
        operational.add(index);
    }
  }
  return operational.has(0);
}

/** How many errors have their stack text in `stack`, plus how many it says it left out. */
function countErrors(stack: string): number {
  const printed = new Set(
    stack.matchAll(/^(?:Caused by: )?\w*Error: (e\d+)$/gm).map(([, id]) => id),
  );
  return stack
    .matchAll(/^\.\.\. (\d+) more left out(?:, \d+ of them unexpected)?$/gm)
    .reduce((count, [, leftOut]) => count + Number(leftOut), printed.size);
}

const shapes = [
  { cycles: false, end: 'marked' },
  { cycles: false, end: 'plain' },
  { cycles: true, end: 'marked' },
  { cycles: true, end: 'plain' },
] as const;

void test.each(shapes, (shape) =>
  test(`for 500 small random graphs of ${JSON.stringify(shape)}, the kind is the one of the rule, and each error of an unexpected graph prints once or is counted as left out, and each member is read at most twice`, () => {
    const seeds = Array.from({ length: 500 }, (_, seed) => seed);

    const wrong = seeds.filter((seed) => {
      const size = 1 + (seed % 40);
      const graph = buildGraph(seed, size, shape);
      const reported = report(graph.thrown);
      const kind = isOperational(graph) ? 'operational' : 'unexpected';
      return (
        reported.kind !== kind ||
        graph.reads() > 2 * graph.links ||
        (reported.kind === 'unexpected' && countErrors(reported.stack) !== size)
      );
    });

    assert.deepEqual(wrong, []);
  }),
);

void test('12 groups that each hold the next one twice are read once to decide and once to print', () => {
  let reads = 0;
  let error: Error = new MarkedError('end');
  for (let level = 0; level < 12; level += 1) {
    error = new AggregateError([], `e${level}`, { cause: error });
    Object.assign(error, {
      errors: new Proxy([error.cause, error.cause], {
        get(target, key) {
          if (key === '0' || key === '1') reads += 1;
          const value: unknown = Reflect.get(target, key);
          return value;
        },
      }),
    });
  }
  const operational = report(error);
  const operationalReads = reads;
  reads = 0;

  const unexpected = report(
    new AggregateError([error, new TypeError('x is undefined')]),
  );

  assert.equal(operational.kind, 'operational');
  assert.equal(unexpected.kind, 'unexpected');
  assert.deepEqual([operationalReads, reads], [48, 48]);
});

const largeGraphs = [1000, 10_000, 100_000].flatMap((size) =>
  [1, 2, 3].map((seed) => ({ size, seed })),
);

void test.each(largeGraphs, ({ size, seed }) =>
  test(`for random graphs of ${size} errors from the seed ${seed}, the text is bounded and each member is read at most twice: once to decide, once to print`, () => {
    const marked = buildGraph(seed, size, { cycles: false, end: 'marked' });
    const bug = buildGraph(seed, size, { cycles: false, end: 'plain' });
    const cyclic = buildGraph(seed, size, { cycles: true, end: 'marked' });

    const reports = [marked, bug, cyclic].map(({ thrown }) => report(thrown));

    assert.deepEqual(
      reports.map(({ kind }) => kind),
      ['operational', 'unexpected', 'unexpected'],
    );
    const texts = reports.map((reported) =>
      reported.kind === 'operational' ? reported.message : reported.stack,
    );
    assert.ok(Math.max(...texts.map(({ length }) => length)) <= maxText);
    assert.deepEqual(texts.slice(1).map(countErrors), [size, size]);
    const readsPerLink = [marked, bug, cyclic].map(
      ({ reads, links }) => reads() / links,
    );
    assert.ok(Math.max(...readsPerLink) <= 2, readsPerLink.join(', '));
    assert.ok(Math.min(marked.links, bug.links, cyclic.links) > size / 2);
  }),
);
