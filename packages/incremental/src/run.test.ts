import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import canonicalize from 'canonicalize';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import {
  type EventStream,
  type FailurePolicy,
  type JsonValue,
  type KeepGoingEvent,
  MissingOutputError,
  Pipeline,
  PipelineBusyError,
  type Reason,
  type RunEvent,
  type Stage,
  StageFailedError,
  type StageIdentity,
  StagesFailedError,
} from './index.ts';

// rank reads the corpus and writes a run; score reads the run and writes a
// score; report reads the score.
const files = {
  'code/rank.ts': 'export const rank = 1;\n',
  'code/score.ts': 'export const score = 1;\n',
  'corpus/a.txt': 'a',
} satisfies Readonly<Record<string, string>>;

const lockName = 'incremental.lock.json';

function digest(content: string): string {
  return `sha256:${hash('sha256', content)}`;
}

async function put(root: string, path: string, content: string) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

type Work = Stage['run'];

function writes(root: string, path: string, content: string): Work {
  return () => put(root, path, content);
}

function rank(
  root: string,
  run: Work,
  definition: JsonValue = { depth: 1 },
): Stage {
  return {
    name: 'rank',
    trigger: 'automatic',
    removalPolicy: 'delete',
    inputs: ['corpus'],
    outputs: ['runs/rank.txt'],
    definition,
    code: [pathToFileURL(join(root, 'code/rank.ts'))],
    run,
  };
}

function score(root: string, run: Work, definition: JsonValue = null): Stage {
  return {
    name: 'score',
    trigger: 'automatic',
    removalPolicy: 'delete',
    inputs: ['runs/rank.txt'],
    outputs: ['scores/score.txt'],
    definition,
    code: [pathToFileURL(join(root, 'code/score.ts'))],
    run,
  };
}

function report(root: string, run: Work): Stage {
  return {
    name: 'report',
    trigger: 'automatic',
    removalPolicy: 'delete',
    inputs: ['scores'],
    outputs: ['report.md'],
    definition: null,
    code: [pathToFileURL(join(root, 'code/score.ts'))],
    run,
  };
}

function pipelineOf(root: string, stages: readonly Stage[]): Pipeline {
  return new Pipeline({ root, lock: lockName, stages });
}

// The events a run gave before it ended, and the error it ended with.
async function drain(
  stream: AsyncIterable<KeepGoingEvent>,
): Promise<{ events: unknown[]; error: unknown }> {
  const events: unknown[] = [];
  try {
    for await (const event of stream) events.push(event);
  } catch (error) {
    return { events, error };
  }
  return { events, error: undefined };
}

async function lockText(root: string): Promise<string> {
  return readFile(join(root, lockName), 'utf8');
}

// The fields of a value that must be an object (copied from plan.test.ts).
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null)
    throw new TypeError(`${String(value)} is not an object`);
  return { ...value };
}

// The entry of each stage in the lock that a run wrote.
async function lockStages(root: string): Promise<Record<string, unknown>> {
  return record(record(JSON.parse(await lockText(root)))['stages']);
}

test('a first run runs each stage in order and writes the lock in its documented form', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const pipeline = pipelineOf(root.path, [
    score(root.path, writes(root.path, 'scores/score.txt', '0.5')),
    rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
  ]);

  // Act
  const events = await Array.fromAsync(pipeline.run());

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'rank', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'rank' },
    { type: 'start', stage: 'score', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'score' },
  ]);
  assert.equal(
    await lockText(root.path),
    `${JSON.stringify(
      {
        version: 3,
        stages: {
          rank: {
            removalPolicy: 'delete',
            definition: digest('{"depth":1}'),
            modules: { 'code/rank.ts': digest(files['code/rank.ts']) },
            packages: {},
            inputs: { 'corpus/a.txt': digest('a') },
            outputs: { 'runs/rank.txt': digest('ranked') },
            formerOutputs: {},
          },
          score: {
            removalPolicy: 'delete',
            definition: digest('null'),
            modules: { 'code/score.ts': digest(files['code/score.ts']) },
            packages: {},
            inputs: { 'runs/rank.txt': digest('ranked') },
            outputs: { 'scores/score.txt': digest('0.5') },
            formerOutputs: {},
          },
        },
      },
      null,
      2,
    )}\n`,
  );
});

test('a host reads each event of a run by its type, and an event type that no run gives does not compile', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const pipeline = pipelineOf(root.path, [
    rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
  ]);

  // Act
  const reasons: Reason[] = [];
  const unknownTypes: string[] = [];
  for await (const event of pipeline.run()) {
    if (event.type === 'start') reasons.push(...event.reasons);
    // @ts-expect-error a run gives no event of this type
    if (event.type === 'skipped') unknownTypes.push('skipped');
  }

  // Assert
  assert.deepEqual(reasons, [{ kind: 'never-run' }]);
  assert.deepEqual(unknownTypes, []);
});

test("a run is a stream with Node's operators: take ends it before the next stage starts", async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const called: string[] = [];
  const stream = pipelineOf(root.path, [
    rank(root.path, async () => {
      called.push('rank');
      await put(root.path, 'runs/rank.txt', 'ranked');
    }),
    score(root.path, async () => {
      called.push('score');
    }),
  ]).run();

  // Act
  const events: unknown = await stream.take(2).toArray();
  // take() destroys the run with an AbortError, so once() would reject.
  if (!stream.closed)
    await new Promise<void>((resolve) => {
      stream.once('close', () => {
        resolve();
      });
    });

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'rank', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'rank' },
  ]);
  assert.deepEqual(called, ['rank']);
});

test('a stage runs while the host still handles its start event', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const begun: PromiseWithResolvers<void> = Promise.withResolvers();
  const pipeline = pipelineOf(root.path, [
    rank(root.path, async () => {
      begun.resolve();
      await put(root.path, 'runs/rank.txt', 'ranked');
    }),
  ]);

  // Act: the host leaves the start event only after the stage has begun. A run
  // that waits for the host never gets there, and the time limit of the test
  // target fails the test.
  const handled: string[] = [];
  for await (const event of pipeline.run()) {
    if (event.type === 'start') await begun.promise;
    handled.push(event.type);
  }

  // Assert
  assert.deepEqual(handled, ['start', 'done']);
});

test('a second run with no change skips every stage, runs nothing and leaves the lock bytes as they were', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const called: string[] = [];
  const stages = [
    rank(root.path, async () => {
      called.push('rank');
      await put(root.path, 'runs/rank.txt', 'ranked');
    }),
    score(root.path, async () => {
      called.push('score');
      await put(root.path, 'scores/score.txt', '0.5');
    }),
  ];
  await Array.fromAsync(pipelineOf(root.path, stages).run());
  const before = await lockText(root.path);
  called.length = 0;

  // Act
  const events = await Array.fromAsync(pipelineOf(root.path, stages).run());

  // Assert
  assert.deepEqual(events, [
    { type: 'skip', stage: 'rank' },
    { type: 'skip', stage: 'score' },
  ]);
  assert.deepEqual(called, []);
  assert.equal(await lockText(root.path), before);
});

void test.each(
  [
    {
      upstream: 'writes the same bytes, so the stage below is cut off',
      written: 'ranked',
      expected: [{ type: 'cutoff', stage: 'score' }],
      scored: [],
    },
    {
      upstream: 'writes other bytes, so the stage below runs',
      written: 'ranked again',
      expected: [
        {
          type: 'start',
          stage: 'score',
          reasons: [
            { kind: 'input', path: 'runs/rank.txt', change: 'modified' },
          ],
        },
        { type: 'done', stage: 'score' },
      ],
      scored: ['score'],
    },
  ] satisfies readonly {
    upstream: string;
    written: string;
    expected: readonly RunEvent[];
    scored: readonly string[];
  }[],
  ({ upstream, written, expected, scored }) =>
    test(`an upstream stage that runs again and ${upstream}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const called: string[] = [];
      const scoring = score(root.path, async () => {
        called.push('score');
        await put(root.path, 'scores/score.txt', '0.5');
      });
      await Array.fromAsync(
        pipelineOf(root.path, [
          rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
          scoring,
        ]).run(),
      );
      called.length = 0;

      // Act
      const events = await Array.fromAsync(
        pipelineOf(root.path, [
          rank(root.path, writes(root.path, 'runs/rank.txt', written), {
            depth: 2,
          }),
          scoring,
        ]).run(),
      );

      // Assert
      assert.deepEqual(events, [
        { type: 'start', stage: 'rank', reasons: [{ kind: 'definition' }] },
        { type: 'done', stage: 'rank' },
        ...expected,
      ]);
      assert.deepEqual(called, scored);
    }),
);

void test.each(
  [
    {
      failure: 'throws',
      run: (): Work => () => Promise.reject(new Error('the scorer broke')),
      cause: (error: unknown) => {
        assert.ok(Error.isError(error));
        assert.equal(error.message, 'the scorer broke');
      },
    },
    {
      failure: 'does not write a declared output',
      run:
        (root: string): Work =>
        () =>
          rm(join(root, 'scores/score.txt')),
      cause: (error: unknown) => {
        assert.ok(error instanceof MissingOutputError);
        assert.equal(error.path, 'scores/score.txt');
      },
    },
  ],
  ({ failure, run, cause }) =>
    test(`a stage that ${failure} ends the run with StageFailedError; the stages before it stay in the lock, it keeps its old entry, and no stage after it runs`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const reported: string[] = [];
      const reporting = report(root.path, async () => {
        reported.push('report');
        await put(root.path, 'report.md', '# Report');
      });
      await Array.fromAsync(
        pipelineOf(root.path, [
          rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
          score(root.path, writes(root.path, 'scores/score.txt', '0.5')),
          reporting,
        ]).run(),
      );
      const before: unknown = JSON.parse(await lockText(root.path));
      reported.length = 0;

      // Act
      const { events, error } = await drain(
        pipelineOf(root.path, [
          rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
          score(root.path, run(root.path), { measure: 'ndcg' }),
          reporting,
        ]).run(),
      );

      // Assert
      assert.deepEqual(events, [
        { type: 'skip', stage: 'rank' },
        { type: 'start', stage: 'score', reasons: [{ kind: 'definition' }] },
      ]);
      assert.ok(error instanceof StageFailedError);
      assert.equal(error.stage, 'score');
      cause(error.cause);
      assert.deepEqual(reported, []);
      assert.deepEqual(JSON.parse(await lockText(root.path)), before);
    }),
);

test('a run gives the same named error for a missing output and for an output path through a file', async () => {
  // Arrange
  await using missing = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  await using throughFile = await new TemporaryFiles().directory(
    'incremental-',
    { files },
  );

  // Act
  const ofMissing = await drain(
    pipelineOf(missing.path, [rank(missing.path, async () => {})]).run(),
  );
  const ofThroughFile = await drain(
    pipelineOf(throughFile.path, [
      rank(throughFile.path, writes(throughFile.path, 'runs', 'a file')),
    ]).run(),
  );

  // Assert
  assert.ok(ofThroughFile.error instanceof StageFailedError);
  assert.ok(ofThroughFile.error.cause instanceof MissingOutputError);
  assert.equal(ofThroughFile.error.cause.path, 'runs/rank.txt');
  assert.deepEqual(ofThroughFile, ofMissing);
});

test('a stage whose output folder became a file runs again with a deleted output, and can put it right', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const ranking = rank(root.path, async () => {
    await rm(join(root.path, 'runs'), { recursive: true, force: true });
    await put(root.path, 'runs/rank.txt', 'ranked');
  });
  await Array.fromAsync(pipelineOf(root.path, [ranking]).run());
  await rm(join(root.path, 'runs'), { recursive: true });
  await put(root.path, 'runs', 'a file');

  // Act
  const events = await Array.fromAsync(pipelineOf(root.path, [ranking]).run());

  // Assert
  assert.deepEqual(events, [
    {
      type: 'start',
      stage: 'rank',
      reasons: [{ kind: 'output', path: 'runs/rank.txt', change: 'deleted' }],
    },
    { type: 'done', stage: 'rank' },
  ]);
});

test('a stage whose code module has a path through a file runs with unresolved code', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const ranking = rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked'));
  await Array.fromAsync(pipelineOf(root.path, [ranking]).run());
  const module = join(root.path, 'code/rank.ts/part.ts');

  // Act
  const events = await Array.fromAsync(
    pipelineOf(root.path, [
      { ...ranking, code: [pathToFileURL(module)] },
    ]).run(),
  );

  // Assert
  assert.deepEqual(events, [
    {
      type: 'start',
      stage: 'rank',
      reasons: [
        { kind: 'module', path: 'code/rank.ts', change: 'deleted' },
        {
          kind: 'untracked-code',
          module,
          specifier: module,
          why: 'unresolved',
        },
      ],
    },
    { type: 'done', stage: 'rank' },
  ]);
});

// The files above with code that imports an installed package.
const withPackage: Readonly<Record<string, string>> = {
  ...files,
  'code/rank.ts': "import { p } from 'pkg';\nexport const rank = p;\n",
  'code/score.ts': "import { p } from 'pkg';\nexport const score = p;\n",
  'node_modules/pkg/package.json': JSON.stringify({
    name: 'pkg',
    version: '1.0.0',
    type: 'module',
    exports: './index.js',
  }),
  'node_modules/pkg/index.js': 'export const p = 1;\n',
};

// The packages of a stage's entry in the lock.
async function packagesOf(
  root: string,
  stage: string,
): Promise<Readonly<Record<string, unknown>>> {
  return record(record((await lockStages(root))[stage])['packages']);
}

test('a package that changed one byte at the same version makes the stage run again', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: withPackage,
  });
  const stages = [
    rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
  ];
  await Array.fromAsync(pipelineOf(root.path, stages).run());
  const before = await packagesOf(root.path, 'rank');
  await put(root.path, 'node_modules/pkg/index.js', 'export const p = 2;\n');

  // Act
  const events = await Array.fromAsync(pipelineOf(root.path, stages).run());

  // Assert
  const after = await packagesOf(root.path, 'rank');
  assert.notEqual(after['pkg'], before['pkg']);
  assert.deepEqual(events, [
    {
      type: 'start',
      stage: 'rank',
      reasons: [
        {
          kind: 'package',
          name: 'pkg',
          change: 'modified',
          before: before['pkg'],
          after: after['pkg'],
          version: '1.0.0',
        },
      ],
    },
    { type: 'done', stage: 'rank' },
  ]);
});

test('a stage that fails after a stage that ran leaves the lock with the new entry of that stage', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });

  // Act
  const { events, error } = await drain(
    pipelineOf(root.path, [
      rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
      score(root.path, () => Promise.reject(new Error('the scorer broke'))),
    ]).run(),
  );

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'rank', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'rank' },
    { type: 'start', stage: 'score', reasons: [{ kind: 'never-run' }] },
  ]);
  assert.ok(error instanceof StageFailedError);
  assert.deepEqual(Object.keys(await lockStages(root.path)), ['rank']);
});

test('the lock lists its stages by name, whatever order they ran in', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });

  // Act
  await Array.fromAsync(
    pipelineOf(root.path, [
      rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
      score(root.path, writes(root.path, 'scores/score.txt', '0.5')),
      report(root.path, writes(root.path, 'report.md', '# Report')),
    ]).run(),
  );

  // Assert
  assert.deepEqual(Object.keys(await lockStages(root.path)), [
    'rank',
    'report',
    'score',
  ]);
});

test('a stage that runs again after an input was deleted no longer records it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: { ...files, 'corpus/b.txt': 'b' },
  });
  const stages = [
    rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
  ];
  await Array.fromAsync(pipelineOf(root.path, stages).run());
  await rm(join(root.path, 'corpus/b.txt'));
  await Array.fromAsync(pipelineOf(root.path, stages).run());

  // Act
  const plan = await pipelineOf(root.path, stages).plan();

  // Assert
  assert.deepEqual(plan.steps, [
    { action: 'skip', stage: 'rank', trigger: 'automatic' },
  ]);
});

test('an input that the stage edits during its run makes the next plan say the input was modified', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const pipeline = pipelineOf(root.path, [
    rank(root.path, async () => {
      await put(root.path, 'corpus/a.txt', 'a, edited during the run');
      await put(root.path, 'runs/rank.txt', 'ranked');
    }),
  ]);
  await Array.fromAsync(pipeline.run());

  // Act
  const plan = await pipeline.plan();

  // Assert
  assert.deepEqual(plan.steps, [
    {
      action: 'run',
      stage: 'rank',
      trigger: 'automatic',
      reasons: [{ kind: 'input', path: 'corpus/a.txt', change: 'modified' }],
    },
  ]);
});

test('a stage gets the input files that were fingerprinted, absolute and sorted', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: { ...files, 'corpus/c.txt': 'c', 'corpus/b/b.txt': 'b' },
  });
  const given: (readonly string[])[] = [];

  // Act
  await Array.fromAsync(
    pipelineOf(root.path, [
      rank(root.path, async ({ inputs }) => {
        given.push(inputs);
        await put(root.path, 'runs/rank.txt', 'ranked');
      }),
    ]).run(),
  );

  // Assert
  assert.deepEqual(given, [
    [
      join(root.path, 'corpus/a.txt'),
      join(root.path, 'corpus/b/b.txt'),
      join(root.path, 'corpus/c.txt'),
    ],
  ]);
});

test('each stage with tracked code gets its fingerprint: the sha256 of the canonical JSON of the definition, modules, packages and inputs that its lock entry records', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: withPackage,
  });
  const given = new Map<string, StageIdentity>();

  // Act
  await Array.fromAsync(
    pipelineOf(root.path, [
      rank(root.path, async ({ identity }) => {
        given.set('rank', identity);
        await put(root.path, 'runs/rank.txt', 'ranked');
      }),
      score(root.path, async ({ identity }) => {
        given.set('score', identity);
        await put(root.path, 'scores/score.txt', '0.5');
      }),
    ]).run(),
  );

  // Assert
  const stages = await lockStages(root.path);
  assert.deepEqual(
    given,
    new Map(
      ['rank', 'score'].map((name) => {
        const { definition, modules, packages, inputs } = record(stages[name]);
        const json = canonicalize({ definition, modules, packages, inputs });
        if (json === undefined) throw new TypeError('The entry has no JSON');
        return [name, { kind: 'tracked', fingerprint: digest(json) }];
      }),
    ),
  );
});

test('a stage with untracked code gets no fingerprint', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: { ...files, 'code/rank.cjs': 'module.exports = 1;\n' },
  });
  const given: StageIdentity[] = [];

  // Act
  await Array.fromAsync(
    pipelineOf(root.path, [
      {
        ...rank(root.path, async ({ identity }) => {
          given.push(identity);
          await put(root.path, 'runs/rank.txt', 'ranked');
        }),
        code: [pathToFileURL(join(root.path, 'code/rank.cjs'))],
      },
    ]).run(),
  );

  // Assert
  assert.deepEqual(given, [{ kind: 'untracked' }]);
});

test('a stage that failed gets the same fingerprint when it runs again', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const given: StageIdentity[] = [];
  await drain(
    pipelineOf(root.path, [
      rank(root.path, ({ identity }) => {
        given.push(identity);
        return Promise.reject(new Error('the ranker broke'));
      }),
    ]).run(),
  );

  // Act
  await Array.fromAsync(
    pipelineOf(root.path, [
      rank(root.path, async ({ identity }) => {
        given.push(identity);
        await put(root.path, 'runs/rank.txt', 'ranked');
      }),
    ]).run(),
  );

  // Assert
  assert.equal(given.length, 2);
  assert.equal(given[0]?.kind, 'tracked');
  assert.deepEqual(given[1], given[0]);
});

test('a stage that runs again because its output changed gets the same fingerprint', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const given: StageIdentity[] = [];
  const stages = [
    rank(root.path, async ({ identity }) => {
      given.push(identity);
      await put(root.path, 'runs/rank.txt', 'ranked');
    }),
  ];
  await Array.fromAsync(pipelineOf(root.path, stages).run());
  await put(root.path, 'runs/rank.txt', 'edited by hand');

  // Act
  const events = await Array.fromAsync(pipelineOf(root.path, stages).run());

  // Assert
  assert.deepEqual(events, [
    {
      type: 'start',
      stage: 'rank',
      reasons: [{ kind: 'output', path: 'runs/rank.txt', change: 'modified' }],
    },
    { type: 'done', stage: 'rank' },
  ]);
  assert.equal(given.length, 2);
  assert.equal(given[0]?.kind, 'tracked');
  assert.deepEqual(given[1], given[0]);
});

void test.each(
  [
    {
      change: 'its definition',
      edit: async () => {},
      definition: { depth: 2 },
    },
    {
      change: 'a module of its code',
      edit: (root: string) =>
        put(
          root,
          'code/rank.ts',
          "import { p } from 'pkg';\nexport const rank = p + 1;\n",
        ),
      definition: { depth: 1 },
    },
    {
      change: 'an installed package',
      edit: (root: string) =>
        put(root, 'node_modules/pkg/index.js', 'export const p = 2;\n'),
      definition: { depth: 1 },
    },
    {
      change: 'an input file',
      edit: (root: string) => put(root, 'corpus/a.txt', 'a, edited'),
      definition: { depth: 1 },
    },
    {
      change: 'a new input file',
      edit: (root: string) => put(root, 'corpus/b.txt', 'b'),
      definition: { depth: 1 },
    },
  ] satisfies readonly {
    change: string;
    edit: (root: string) => Promise<void>;
    definition: JsonValue;
  }[],
  ({ change, edit, definition }) =>
    test(`a change of ${change} changes the fingerprint a stage gets`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files: withPackage,
      });
      const given: StageIdentity[] = [];
      const ranking = (depth: JsonValue) =>
        rank(
          root.path,
          async ({ identity }) => {
            given.push(identity);
            await put(root.path, 'runs/rank.txt', 'ranked');
          },
          depth,
        );
      await Array.fromAsync(
        pipelineOf(root.path, [ranking({ depth: 1 })]).run(),
      );
      await edit(root.path);

      // Act
      await Array.fromAsync(pipelineOf(root.path, [ranking(definition)]).run());

      // Assert
      assert.deepEqual(
        given.map(({ kind }) => kind),
        ['tracked', 'tracked'],
      );
      assert.notDeepEqual(given[1], given[0]);
    }),
);

test('a run never deletes an output: a stage that adds to its folder finds its earlier files', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const found: string[][] = [];
  const judge = (definition: JsonValue, file: string): Stage => ({
    name: 'judge',
    trigger: 'manual',
    removalPolicy: 'retain',
    inputs: ['corpus'],
    outputs: ['judgments'],
    definition,
    code: [pathToFileURL(join(root.path, 'code/score.ts'))],
    run: async () => {
      await mkdir(join(root.path, 'judgments'), { recursive: true });
      found.push((await readdir(join(root.path, 'judgments'))).sort());
      await put(root.path, `judgments/${file}`, '{}');
    },
  });
  await Array.fromAsync(
    pipelineOf(root.path, [judge({ pool: 1 }, 'q1.json')]).run({
      targets: ['judge'],
    }),
  );

  // Act
  await Array.fromAsync(
    pipelineOf(root.path, [judge({ pool: 2 }, 'q2.json')]).run({
      targets: ['judge'],
    }),
  );

  // Assert
  assert.deepEqual(found, [[], ['q1.json']]);
});

test('a manual stage that is not a target does not run and gives no event', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const called: string[] = [];
  const judge: Stage = {
    ...rank(root.path, async () => {
      called.push('judge');
    }),
    name: 'judge',
    trigger: 'manual',
    removalPolicy: 'retain',
  };

  // Act
  const events = await Array.fromAsync(
    pipelineOf(root.path, [
      judge,
      score(root.path, writes(root.path, 'scores/score.txt', '0.5')),
    ]).run(),
  );

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'score', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'score' },
  ]);
  assert.deepEqual(called, []);
});

test('an abort between two stages ends the run with the abort reason before the next stage', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const controller = new AbortController();
  const called: string[] = [];

  // Act
  const { events, error } = await drain(
    pipelineOf(root.path, [
      rank(root.path, async () => {
        await put(root.path, 'runs/rank.txt', 'ranked');
        controller.abort();
      }),
      score(root.path, async () => {
        called.push('score');
      }),
    ]).run({ signal: controller.signal }),
  );

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'rank', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'rank' },
  ]);
  assert.equal(error, controller.signal.reason);
  assert.deepEqual(called, []);
});

test('an abort during a stage reaches the stage, and ends the run with the abort reason', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const controller = new AbortController();
  const stream = pipelineOf(root.path, [
    rank(root.path, async ({ signal }) => {
      await new Promise((resolve) => {
        // A stage that never gets the abort ends after the wait, with no
        // output, and fails with another cause.
        const timer = setTimeout(resolve, 10_000);
        const stop = () => {
          clearTimeout(timer);
          resolve(undefined);
        };
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
      });
      signal.throwIfAborted();
    }),
  ]).run({ signal: controller.signal });

  // Act: the first event is the start of the stage.
  const events: unknown[] = [];
  const error = await (async () => {
    try {
      for await (const event of stream) {
        events.push(event);
        controller.abort();
      }
    } catch (error) {
      return error;
    }
    return undefined;
  })();

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'rank', reasons: [{ kind: 'never-run' }] },
  ]);
  assert.equal(error, controller.signal.reason);
});

// A process that runs a pipeline whose one stage never ends, and says so.
function holderSource(root: string): string {
  return `
    import { Pipeline } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const pipeline = new Pipeline({
      root: ${JSON.stringify(root)},
      lock: ${JSON.stringify(lockName)},
      stages: [{
        name: 'hold',
        trigger: 'automatic',
        removalPolicy: 'delete',
        inputs: [],
        outputs: ['held.txt'],
        definition: null,
        code: [new URL(${JSON.stringify(pathToFileURL(join(root, 'code/rank.ts')).href)})],
        run: () => {
          setInterval(() => {}, 1000);
          process.send({ type: 'running' });
          return new Promise(() => {});
        },
      }],
    });
    for await (const event of pipeline.run());
  `;
}

test('a run while another process runs the pipeline is a PipelineBusyError, and a killed holder frees the lock', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  await using holder = await new NodeCommand(holderSource(root.path), {
    name: 'holder',
    env: process.env,
    clock: globalThis,
  }).start({ ready: { message: 'running' } });
  const called: string[] = [];
  const pipeline = pipelineOf(root.path, [
    rank(root.path, async () => {
      called.push('rank');
      await put(root.path, 'runs/rank.txt', 'ranked');
    }),
  ]);

  // Act
  const busy = await drain(pipeline.run());
  holder.process.signal('SIGKILL');
  await holder.process.ended;
  const after = await Array.fromAsync(pipeline.run());

  // Assert
  assert.deepEqual(busy.events, []);
  assert.ok(busy.error instanceof PipelineBusyError);
  assert.equal(busy.error.lock, `${lockName}.lock`);
  assert.deepEqual(after, [
    { type: 'start', stage: 'rank', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'rank' },
  ]);
  assert.deepEqual(called, ['rank']);
});

void test.each(
  [
    {
      module: 'a .cjs file, also under a package.json of "type": "module"',
      code: {
        'code/package.json': '{"type":"module"}',
        'code/rank.cjs': 'module.exports = 1;\n',
      },
      entry: 'code/rank.cjs',
      reasons: [
        { kind: 'untracked-code', module: 'code/rank.cjs', why: 'commonjs' },
      ],
    },
    {
      module: 'a .js file under a package.json of "type": "commonjs"',
      code: {
        'code/package.json': '{"type":"commonjs"}',
        'code/rank.js': 'export const rank = 1;\n',
      },
      entry: 'code/rank.js',
      reasons: [
        { kind: 'untracked-code', module: 'code/rank.js', why: 'commonjs' },
      ],
    },
    {
      module: 'a .js file with no package.json "type" and no import or export',
      code: { 'code/rank.js': 'globalThis.rank = 1;\n' },
      entry: 'code/rank.js',
      reasons: [
        { kind: 'untracked-code', module: 'code/rank.js', why: 'commonjs' },
      ],
    },
    {
      module: 'an ES module that requires through createRequire',
      code: {
        'code/rank.mjs': [
          "import { createRequire } from 'node:module';",
          'const require = createRequire(import.meta.url);',
          "export const rank = require('./helper.cjs');",
          '',
        ].join('\n'),
      },
      entry: 'code/rank.mjs',
      reasons: [
        {
          kind: 'untracked-code',
          module: 'code/rank.mjs',
          specifier: 'createRequire(import.meta.url)',
          why: 'require',
        },
        {
          kind: 'untracked-code',
          module: 'code/rank.mjs',
          specifier: "require('./helper.cjs')",
          why: 'require',
        },
      ],
    },
    {
      module: 'an ES module that calls module.require',
      code: {
        'code/rank.mjs': "export const rank = module.require('./x.cjs');\n",
      },
      entry: 'code/rank.mjs',
      reasons: [
        {
          kind: 'untracked-code',
          module: 'code/rank.mjs',
          specifier: "module.require('./x.cjs')",
          why: 'require',
        },
      ],
    },
  ] satisfies readonly {
    module: string;
    code: Readonly<Record<string, string>>;
    entry: string;
    reasons: readonly Reason[];
  }[],
  ({ module, code, entry, reasons }) =>
    test(`${module} is untracked code, so its stage runs at every call`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files: { ...files, ...code },
      });
      const stages = [
        {
          ...rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
          code: [pathToFileURL(join(root.path, entry))] as const,
        },
      ];
      await Array.fromAsync(pipelineOf(root.path, stages).run());

      // Act
      const events = await Array.fromAsync(pipelineOf(root.path, stages).run());

      // Assert
      assert.deepEqual(events, [
        { type: 'start', stage: 'rank', reasons },
        { type: 'done', stage: 'rank' },
      ]);
    }),
);

void test.each(
  [
    {
      module: 'a .js file with no package.json "type" and an import',
      code: {
        'code/rank.js': "import './helper.js';\n",
        'code/helper.js': 'export const helper = 1;\n',
      },
      entry: 'code/rank.js',
    },
    {
      module: 'a .js file under a package.json of "type": "module"',
      code: {
        'code/package.json': '{"type":"module"}',
        'code/rank.js': 'globalThis.rank = 1;\n',
      },
      entry: 'code/rank.js',
    },
  ],
  ({ module, code, entry }) =>
    test(`${module} is an ES module, so its stage is skipped when nothing changed`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files: { ...files, ...code },
      });
      const stages = [
        {
          ...rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
          code: [pathToFileURL(join(root.path, entry))] as const,
        },
      ];
      await Array.fromAsync(pipelineOf(root.path, stages).run());

      // Act
      const events = await Array.fromAsync(pipelineOf(root.path, stages).run());

      // Assert
      assert.deepEqual(events, [{ type: 'skip', stage: 'rank' }]);
    }),
);

// A stage that reads what the stages in `reads` wrote, and writes made/<name>.
function making(
  root: string,
  name: string,
  reads: readonly string[],
  run: Work,
): Stage {
  return {
    name,
    trigger: 'automatic',
    removalPolicy: 'delete',
    inputs: reads.map((read) => `made/${read}`),
    outputs: [`made/${name}`],
    definition: null,
    code: [pathToFileURL(join(root, 'code/rank.ts'))],
    run,
  };
}

function breaks(message: string): Work {
  return () => Promise.reject(new Error(message));
}

// Resolves when the run behind a stream that a host left has ended.
async function closed(stream: EventStream<KeepGoingEvent>): Promise<void> {
  if (stream.closed) return;
  await new Promise<void>((resolve) => {
    stream.once('close', () => {
      resolve();
    });
  });
}

test('a keep-going run runs each stage that reads nothing from a failed one; each stage below it, at any depth and also when it was up to date, gives upstream-failed and does not run', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const called: string[] = [];
  const working = (name: string, reads: readonly string[]) =>
    making(root.path, name, reads, async () => {
      called.push(name);
      await put(root.path, `made/${name}`, name);
    });
  const below = [
    working('left', ['top']),
    working('right', ['top']),
    working('bottom', ['left', 'right']),
  ];
  await Array.fromAsync(
    pipelineOf(root.path, [working('top', []), ...below]).run(),
  );
  called.length = 0;

  // Act
  const { events, error } = await drain(
    pipelineOf(root.path, [
      {
        ...making(root.path, 'top', [], breaks('no key')),
        definition: 'edited',
      },
      ...below,
      working('other', []),
      working('last', ['other']),
    ]).run({ failurePolicy: 'keep-going' }),
  );

  // Assert
  assert.ok(error instanceof StagesFailedError);
  assert.deepEqual(events, [
    { type: 'start', stage: 'top', reasons: [{ kind: 'definition' }] },
    { type: 'failed', stage: 'top', error: error.errors[0] },
    { type: 'upstream-failed', stage: 'left', failed: ['top'] },
    { type: 'upstream-failed', stage: 'right', failed: ['top'] },
    { type: 'upstream-failed', stage: 'bottom', failed: ['top'] },
    { type: 'start', stage: 'other', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'other' },
    { type: 'start', stage: 'last', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'last' },
  ]);
  assert.deepEqual(called, ['other', 'last']);
});

test('a stage below two failed stages names both, in run order and not in the order of the list', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const pipeline = pipelineOf(root.path, [
    making(root.path, 'late', ['first'], breaks('late broke')),
    making(root.path, 'early', [], breaks('early broke')),
    making(root.path, 'first', [], writes(root.path, 'made/first', 'first')),
    making(root.path, 'below', ['late', 'early'], breaks('never runs')),
  ]);

  // Act
  const { events } = await drain(pipeline.run({ failurePolicy: 'keep-going' }));

  // Assert
  assert.deepEqual(events.at(-1), {
    type: 'upstream-failed',
    stage: 'below',
    failed: ['early', 'late'],
  });
});

void test.each(
  [
    { failing: ['a'], message: '1 stage failed' },
    { failing: ['a', 'c'], message: '2 stages failed' },
  ],
  ({ failing, message }) =>
    test(`a keep-going run ends with one StagesFailedError that holds the error of each failed event: ${message}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const pipeline = pipelineOf(
        root.path,
        ['a', 'b', 'c'].map((name) =>
          making(
            root.path,
            name,
            [],
            failing.includes(name)
              ? breaks(`${name} broke`)
              : writes(root.path, `made/${name}`, name),
          ),
        ),
      );

      // Act
      const given: StageFailedError[] = [];
      const error = await (async () => {
        try {
          for await (const event of pipeline.run({
            failurePolicy: 'keep-going',
          }))
            if (event.type === 'failed') given.push(event.error);
        } catch (error) {
          return error;
        }
        return undefined;
      })();

      // Assert
      assert.ok(error instanceof StagesFailedError);
      assert.equal(error.message, message);
      assert.deepEqual(
        error.errors.map(({ stage, cause }) => [
          stage,
          Error.isError(cause) ? cause.message : cause,
        ]),
        failing.map((name) => [name, `${name} broke`]),
      );
      assert.equal(given.length, failing.length);
      for (const [index, each] of given.entries())
        assert.equal(error.errors[index], each);
    }),
);

test('a keep-going run in which no stage failed ends with no error', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const pipeline = pipelineOf(root.path, [
    making(root.path, 'a', [], writes(root.path, 'made/a', 'a')),
  ]);

  // Act
  const events = await Array.fromAsync(
    pipeline.run({ failurePolicy: 'keep-going' }),
  );

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'a', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'a' },
  ]);
});

void test.each(
  [
    { policy: 'without a failure policy', options: {} },
    { policy: 'under stop', options: { failurePolicy: 'stop' } },
  ] satisfies readonly {
    policy: string;
    options: { failurePolicy?: 'stop' };
  }[],
  ({ policy, options }) =>
    test(`${policy}, a run ends at the first failed stage with its StageFailedError, and gives no failed event and no event of a later stage`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const pipeline = pipelineOf(root.path, [
        making(root.path, 'a', [], breaks('a broke')),
        making(root.path, 'below', ['a'], breaks('never runs')),
        making(root.path, 'other', [], writes(root.path, 'made/other', '1')),
      ]);

      // Act
      const { events, error } = await drain(pipeline.run(options));

      // Assert
      assert.deepEqual(events, [
        { type: 'start', stage: 'a', reasons: [{ kind: 'never-run' }] },
      ]);
      assert.ok(error instanceof StageFailedError);
      assert.equal(error.stage, 'a');
      await assert.rejects(lockText(root.path), { code: 'ENOENT' });
    }),
);

test('a host cannot ask a stop run for a failed or an upstream-failed event, and a policy in a variable gives both', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const pipeline = pipelineOf(root.path, [
    making(root.path, 'a', [], breaks('a broke')),
    making(root.path, 'below', ['a'], breaks('never runs')),
  ]);
  const seen: string[] = [];
  const read = async (failurePolicy: FailurePolicy) => {
    for await (const event of pipeline.run({ failurePolicy }))
      if (event.type === 'failed') seen.push(`${event.error.stage} failed`);
      else if (event.type === 'upstream-failed') seen.push(...event.failed);
  };

  // Act
  await assert.rejects(async () => {
    for await (const event of pipeline.run({ failurePolicy: 'stop' })) {
      // @ts-expect-error a stop run gives no event of this type
      if (event.type === 'failed') seen.push('failed');
      // @ts-expect-error a stop run gives no event of this type
      if (event.type === 'upstream-failed') seen.push('upstream-failed');
    }
  }, StageFailedError);
  await assert.rejects(read('stop'), StageFailedError);
  await assert.rejects(read('keep-going'), StagesFailedError);

  // Assert
  assert.deepEqual(seen, ['a failed', 'a']);
});

test('after a keep-going run the lock has the new entry of each stage that ran and the old entry of each other one; the next run starts the repaired stage and the stale ones below it, and no other', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const top = (run: Work) => making(root.path, 'top', [], run);
  const writing = (name: string, reads: readonly string[], content = name) =>
    making(root.path, name, reads, writes(root.path, `made/${name}`, content));
  await Array.fromAsync(
    pipelineOf(root.path, [
      top(writes(root.path, 'made/top', 'top')),
      writing('below', ['top']),
      writing('other', []),
    ]).run(),
  );
  const before = await lockStages(root.path);
  const edited = [
    writing('below', ['top']),
    writing('new', ['top']),
    { ...writing('other', [], 'other, again'), definition: 'edited' },
  ];

  // Act
  await drain(
    pipelineOf(root.path, [
      { ...top(breaks('no key')), definition: 'edited' },
      ...edited,
    ]).run({ failurePolicy: 'keep-going' }),
  );
  const after = await lockStages(root.path);
  const events = await Array.fromAsync(
    pipelineOf(root.path, [
      {
        ...top(writes(root.path, 'made/top', 'top, again')),
        definition: 'edited',
      },
      ...edited,
    ]).run({ failurePolicy: 'keep-going' }),
  );

  // Assert
  assert.deepEqual(Object.keys(after), ['below', 'other', 'top']);
  assert.deepEqual(after['top'], before['top']);
  assert.deepEqual(after['below'], before['below']);
  assert.equal(record(after['other'])['definition'], digest('"edited"'));
  assert.deepEqual(events, [
    { type: 'start', stage: 'top', reasons: [{ kind: 'definition' }] },
    { type: 'done', stage: 'top' },
    {
      type: 'start',
      stage: 'below',
      reasons: [{ kind: 'input', path: 'made/top', change: 'modified' }],
    },
    { type: 'done', stage: 'below' },
    { type: 'start', stage: 'new', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'new' },
    { type: 'skip', stage: 'other' },
  ]);
});

test('a stage below a failed one is cut off in the next run when the repaired stage writes the bytes that the lock has', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const over = (run: Work, definition: JsonValue) =>
    pipelineOf(root.path, [
      { ...making(root.path, 'top', [], run), definition },
      making(root.path, 'below', ['top'], writes(root.path, 'made/below', '1')),
    ]);
  const work = writes(root.path, 'made/top', 'top');
  await Array.fromAsync(over(work, 1).run());
  await drain(over(breaks('no key'), 2).run({ failurePolicy: 'keep-going' }));

  // Act
  const events = await Array.fromAsync(over(work, 2).run());

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'top', reasons: [{ kind: 'definition' }] },
    { type: 'done', stage: 'top' },
    { type: 'cutoff', stage: 'below' },
  ]);
});

void test.each(
  [
    {
      wrote: 'its recorded bytes again is skipped by the next run',
      content: 'recorded',
      expected: [{ type: 'skip', stage: 'a' }],
    },
    {
      wrote: 'other bytes runs again',
      content: 'half of it',
      expected: [
        {
          type: 'start',
          stage: 'a',
          reasons: [{ kind: 'output', path: 'made/a', change: 'modified' }],
        },
        { type: 'done', stage: 'a' },
      ],
    },
  ] satisfies readonly {
    wrote: string;
    content: string;
    expected: readonly RunEvent[];
  }[],
  ({ wrote, content, expected }) =>
    test(`a stage that failed after it wrote ${wrote}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const over = (run: Work) =>
        pipelineOf(root.path, [making(root.path, 'a', [], run)]);
      const work = writes(root.path, 'made/a', 'recorded');
      await Array.fromAsync(over(work).run());
      await rm(join(root.path, 'made/a'));
      const failed = await drain(
        over(async () => {
          await put(root.path, 'made/a', content);
          throw new Error('broke after it wrote');
        }).run({ failurePolicy: 'keep-going' }),
      );

      // Act
      const events = await Array.fromAsync(over(work).run());

      // Assert
      assert.ok(failed.error instanceof StagesFailedError);
      assert.deepEqual(events, expected);
    }),
);

test('a keep-going run goes past a declared output that is missing after the run', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const pipeline = pipelineOf(root.path, [
    making(root.path, 'a', [], async () => {}),
    making(root.path, 'b', [], writes(root.path, 'made/b', 'b')),
  ]);

  // Act
  const { events, error } = await drain(
    pipeline.run({ failurePolicy: 'keep-going' }),
  );

  // Assert
  assert.deepEqual(events.at(-1), { type: 'done', stage: 'b' });
  assert.ok(error instanceof StagesFailedError);
  assert.ok(error.errors[0].cause instanceof MissingOutputError);
});

test('a code module that does not parse ends a keep-going run at once, with its own error and not with a StagesFailedError', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: { ...files, 'code/broken.ts': 'export const = 1;\n' },
  });
  const called: string[] = [];
  const pipeline = pipelineOf(root.path, [
    making(root.path, 'a', [], breaks('a broke')),
    {
      ...making(root.path, 'broken', [], breaks('never runs')),
      code: [pathToFileURL(join(root.path, 'code/broken.ts'))],
    },
    making(root.path, 'c', [], async () => {
      called.push('c');
    }),
  ]);

  // Act
  const { events, error } = await drain(
    pipeline.run({ failurePolicy: 'keep-going' }),
  );

  // Assert
  assert.equal(events.length, 2);
  assert.partialDeepStrictEqual(events[1], { type: 'failed', stage: 'a' });
  assert.ok(error instanceof SyntaxError);
  assert.deepEqual(called, []);
});

void test.each(
  [
    {
      manual: 'is a target passes the failure on',
      targets: ['judge', 'reader'],
      expected: [
        ['start', 'top'],
        ['failed', 'top'],
        ['upstream-failed', 'judge'],
        ['upstream-failed', 'reader'],
      ],
    },
    {
      manual: 'is held passes no failure on: the stage that reads it runs',
      targets: ['top', 'reader'],
      expected: [
        ['start', 'top'],
        ['failed', 'top'],
        ['start', 'reader'],
        ['done', 'reader'],
      ],
    },
  ] satisfies readonly {
    manual: string;
    targets: readonly [string, ...string[]];
    expected: readonly (readonly [KeepGoingEvent['type'], string])[];
  }[],
  ({ manual, targets, expected }) =>
    test(`under keep-going, a manual stage that ${manual}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files: { ...files, 'made/judge': 'graded before' },
      });
      const pipeline = pipelineOf(root.path, [
        making(root.path, 'top', [], breaks('no key')),
        {
          ...making(root.path, 'judge', ['top'], breaks('never runs')),
          trigger: 'manual',
        },
        making(
          root.path,
          'reader',
          ['judge'],
          writes(root.path, 'made/reader', '1'),
        ),
      ]);

      // Act
      const given: (readonly [string, string])[] = [];
      await (async () => {
        for await (const event of pipeline.run({
          targets,
          failurePolicy: 'keep-going',
        }))
          given.push([event.type, event.stage]);
      })().catch((error: unknown) => {
        assert.ok(error instanceof StagesFailedError);
      });

      // Assert
      assert.deepEqual(given, expected);
    }),
);

void test.each(
  [
    {
      stage: 'then ends as usual',
      end: async () => {},
      last: [{ type: 'done', stage: 'b' }],
    },
    {
      stage: 'then throws',
      end: () => Promise.reject(new Error('stopped')),
      last: [],
    },
  ] satisfies readonly {
    stage: string;
    end: () => Promise<void>;
    last: readonly RunEvent[];
  }[],
  ({ stage, end, last }) =>
    test(`a keep-going run that had a failure and is aborted during a stage that ${stage} ends with the abort reason, and no later stage gives an event`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const controller = new AbortController();
      const pipeline = pipelineOf(root.path, [
        making(root.path, 'a', [], breaks('a broke')),
        making(root.path, 'b', [], async () => {
          await put(root.path, 'made/b', 'b');
          controller.abort();
          await end();
        }),
        making(root.path, 'below', ['a'], breaks('never runs')),
        making(root.path, 'c', [], breaks('never runs')),
      ]);

      // Act
      const { events, error } = await drain(
        pipeline.run({
          signal: controller.signal,
          failurePolicy: 'keep-going',
        }),
      );

      // Assert
      assert.equal(error, controller.signal.reason);
      assert.partialDeepStrictEqual(events[1], { type: 'failed', stage: 'a' });
      assert.deepEqual(events.slice(2), [
        { type: 'start', stage: 'b', reasons: [{ kind: 'never-run' }] },
        ...last,
      ]);
    }),
);

test('an abort while the last failed event still waits in the stream ends a keep-going run with the abort reason', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const controller = new AbortController();
  const stream = pipelineOf(root.path, [
    making(root.path, 'a', [], breaks('a broke')),
  ]).run({ signal: controller.signal, failurePolicy: 'keep-going' });

  // Act: the host holds the start event until the failed event waits behind it.
  const types: string[] = [];
  const error = await (async () => {
    try {
      for await (const event of stream) {
        types.push(event.type);
        if (event.type !== 'start') continue;
        while (stream.readableLength === 0 && !stream.destroyed)
          await scheduler.yield();
        controller.abort();
      }
    } catch (error) {
      return error;
    }
    return undefined;
  })();

  // Assert
  assert.deepEqual(types, ['start', 'failed']);
  assert.equal(error, controller.signal.reason);
});

test('a host that breaks at a failed event starts no later stage, and the next run gets the file lock', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const called: string[] = [];
  const pipeline = pipelineOf(root.path, [
    making(root.path, 'a', [], breaks('a broke')),
    making(root.path, 'b', [], async () => {
      called.push('b');
      await put(root.path, 'made/b', 'b');
    }),
  ]);
  const stream = pipeline.run({ failurePolicy: 'keep-going' });

  // Act
  for await (const event of stream) if (event.type === 'failed') break;
  const before = [...called];
  const next = await drain(pipeline.run({ failurePolicy: 'keep-going' }));

  // Assert
  assert.deepEqual(before, []);
  assert.deepEqual(called, ['b']);
  assert.ok(next.error instanceof StagesFailedError);
});

void test.each(
  [
    {
      host: 'breaks at the start event',
      stop: async (stream: EventStream<RunEvent>) => {
        for await (const { type } of stream) if (type === 'start') break;
      },
    },
    {
      host: 'throws at the start event',
      stop: async (stream: EventStream<RunEvent>) => {
        const mine = new Error('mine');
        await assert.rejects(
          async () => {
            for await (const { type } of stream)
              if (type === 'start') throw mine;
          },
          (error) => error === mine,
        );
      },
    },
    {
      host: 'reads take(1) to its end',
      stop: async (stream: EventStream<RunEvent>) => {
        await stream.take(1).toArray();
      },
    },
    {
      host: 'disposes of the stream after the first event',
      stop: async (stream: EventStream<RunEvent>) => {
        await stream[Symbol.asyncIterator]().next();
        await stream[Symbol.asyncDispose]();
      },
    },
    {
      host: 'destroys the stream after the first event and waits for its close',
      stop: async (stream: EventStream<RunEvent>) => {
        await stream[Symbol.asyncIterator]().next();
        stream.destroy();
        await closed(stream);
      },
    },
    {
      host: 'finds the first event and waits for the close of the stream',
      stop: async (stream: EventStream<RunEvent>) => {
        await stream.find(() => true);
        await closed(stream);
      },
    },
  ],
  ({ host, stop }) =>
    test(`a host that ${host} gets the file lock when it runs again at once, 100 times`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const pipeline = pipelineOf(root.path, [
        rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
      ]);
      const errors: unknown[] = [];

      // Act: without its output, the stage starts in each run that is stopped.
      for (let time = 0; time < 100; time++) {
        await rm(join(root.path, 'runs'), { recursive: true, force: true });
        await stop(pipeline.run());
        const { error } = await drain(pipeline.run());
        if (error !== undefined) errors.push(error);
      }

      // Assert
      assert.deepEqual(errors, []);
    }),
);

test('a break during the work of a stage returns once that stage is recorded, and no later stage starts', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const begun: PromiseWithResolvers<void> = Promise.withResolvers();
  const finish: PromiseWithResolvers<void> = Promise.withResolvers();
  const called: string[] = [];
  const pipeline = pipelineOf(root.path, [
    making(root.path, 'a', [], async () => {
      called.push('a');
      begun.resolve();
      await finish.promise;
      await put(root.path, 'made/a', 'a');
    }),
    making(root.path, 'b', [], async () => {
      called.push('b');
      await put(root.path, 'made/b', 'b');
    }),
  ]);
  const stream = pipeline.run();
  const returned: string[] = [];

  // Act: the turns of the event loop give a break that does not wait the time
  // to return while the stage still works.
  const left = (async () => {
    for await (const { type } of stream) {
      await begun.promise;
      if (type === 'start') break;
    }
    returned.push('the break');
  })();
  while (!stream.destroyed) await scheduler.yield();
  for (let turn = 0; turn < 100; turn++) await scheduler.yield();
  const returnedEarly = [...returned];
  finish.resolve();
  await left;
  const calledBefore = [...called];
  const next = await Array.fromAsync(pipeline.run());

  // Assert
  assert.deepEqual(returnedEarly, []);
  assert.deepEqual(calledBefore, ['a']);
  assert.deepEqual(
    next.map(({ type, stage }) => [type, stage]),
    [
      ['skip', 'a'],
      ['start', 'b'],
      ['done', 'b'],
    ],
  );
});

const unwritable =
  process.platform === 'win32' || process.getuid?.() === 0
    ? 'chmod does not refuse a write in a folder on Windows or for root'
    : false;

void test.each(
  [
    { moment: 'while the stage works', leavesFirst: true },
    { moment: 'after the write was refused', leavesFirst: false },
  ],
  ({ moment, leavesFirst }) =>
    test(
      `a break ${moment} throws the error of a lock that cannot be written after the stage, and the file lock is free in its catch`,
      { skip: unwritable },
      async () => {
        // Arrange: the first work of the stage leaves a root that refuses the
        // new lock. One of the host and the stage waits for the other.
        await using root = await new TemporaryFiles().directory(
          'incremental-',
          { files },
        );
        const called: string[] = [];
        const ended = async () => {
          while (!stream.destroyed) await scheduler.yield();
        };
        const pipeline = pipelineOf(root.path, [
          making(root.path, 'a', [], async () => {
            called.push('a');
            await put(root.path, 'made/a', 'a');
            if (called.length > 1) return;
            if (leavesFirst) await ended();
            await chmod(root.path, 0o555);
          }),
        ]);
        const stream = pipeline.run();

        // Act
        const errors: unknown[] = [];
        const next: unknown[] = [];
        try {
          for await (const { type } of stream) {
            if (!leavesFirst) await ended();
            if (type === 'start') break;
          }
        } catch (error) {
          await chmod(root.path, 0o755);
          errors.push(error);
          next.push(...(await Array.fromAsync(pipeline.run())));
        } finally {
          await chmod(root.path, 0o755);
        }

        // Assert
        assert.equal(errors.length, 1);
        assert.equal(record(errors[0])['code'], 'EACCES');
        assert.deepEqual(next, [
          { type: 'start', stage: 'a', reasons: [{ kind: 'never-run' }] },
          { type: 'done', stage: 'a' },
        ]);
      },
    ),
);

test(
  'a host that throws in its loop gets its own error, also when the lock cannot be written after the stage',
  { skip: unwritable },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('incremental-', {
      files,
    });
    const stream = pipelineOf(root.path, [
      making(root.path, 'a', [], async () => {
        await put(root.path, 'made/a', 'a');
        while (!stream.destroyed) await scheduler.yield();
        await chmod(root.path, 0o555);
      }),
    ]).run();
    const mine = new Error('mine');

    // Act, Assert
    try {
      await assert.rejects(
        async () => {
          for await (const { type } of stream) if (type === 'start') throw mine;
        },
        (error) => error === mine,
      );
    } finally {
      await chmod(root.path, 0o755);
    }
    await assert.rejects(lockText(root.path), { code: 'ENOENT' });
  },
);

void test.each(
  [
    {
      host: 'finds the first event and disposes of the stream',
      leave: async (stream: EventStream<RunEvent>) => {
        await stream.find(() => true);
        await stream[Symbol.asyncDispose]();
      },
      codes: ['EACCES'],
    },
    {
      host: 'breaks out of a loop over filter() and disposes of the stream',
      leave: async (stream: EventStream<RunEvent>) => {
        for await (const { type } of stream.filter(() => true))
          if (type === 'start') break;
        await stream[Symbol.asyncDispose]();
      },
      codes: ['EACCES'],
    },
    {
      host: 'reads the first event and disposes of the stream',
      leave: async (stream: EventStream<RunEvent>) => {
        await stream[Symbol.asyncIterator]().next();
        await stream[Symbol.asyncDispose]();
      },
      codes: ['EACCES'],
    },
    {
      host: 'destroys the stream and listens for its error',
      leave: async (stream: EventStream<RunEvent>) => {
        await stream[Symbol.asyncIterator]().next();
        // Rejects with the `error` event.
        const close = once(stream, 'close');
        stream.destroy();
        await close;
      },
      codes: ['EACCES'],
    },
    {
      host: 'destroys the stream with an error of its own and listens for its error',
      leave: async (stream: EventStream<RunEvent>) => {
        await stream[Symbol.asyncIterator]().next();
        const close = once(stream, 'close');
        stream.destroy(Object.assign(new Error('mine'), { code: 'MINE' }));
        await close;
      },
      codes: ['EACCES', 'MINE'],
    },
  ],
  ({ host, leave, codes }) =>
    test(
      `a host that ${host} during a stage gets the error of a lock that cannot be written after it`,
      { skip: unwritable },
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory(
          'incremental-',
          { files },
        );
        const stream = pipelineOf(root.path, [
          making(root.path, 'a', [], async () => {
            await put(root.path, 'made/a', 'a');
            while (!stream.destroyed) await scheduler.yield();
            await chmod(root.path, 0o555);
          }),
        ]).run();

        // Act
        const errors: unknown[] = [];
        try {
          await leave(stream);
        } catch (error) {
          const heard: readonly unknown[] =
            error instanceof AggregateError ? error.errors : [error];
          errors.push(...heard);
        } finally {
          await closed(stream);
          await chmod(root.path, 0o755);
        }

        // Assert
        assert.deepEqual(
          errors.map((error) => record(error)['code']),
          codes,
        );
      },
    ),
);

void test.each(
  [
    { host: 'breaks during it', breaksOut: true },
    { host: 'reads the run to its end', breaksOut: false },
  ],
  ({ host, breaksOut }) =>
    test(
      `under keep-going, a stage that leaves the folder of its output closed to a look-up ends the run with that error, not with a failure of the stage, when the host ${host}`,
      { skip: unwritable },
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory(
          'incremental-',
          { files },
        );
        const stream = pipelineOf(root.path, [
          making(root.path, 'a', [], async () => {
            await put(root.path, 'made/a', 'a');
            while (breaksOut && !stream.destroyed) await scheduler.yield();
            await chmod(join(root.path, 'made'), 0o000);
          }),
        ]).run({ failurePolicy: 'keep-going' });

        // Act, Assert
        try {
          await assert.rejects(
            async () => {
              for await (const { type } of stream)
                if (breaksOut && type === 'start') break;
            },
            { code: 'EACCES', syscall: 'stat' },
          );
        } finally {
          await chmod(join(root.path, 'made'), 0o755);
        }
      },
    ),
);

void test.each(
  (['stop', 'keep-going'] as const).flatMap((failurePolicy) => [
    {
      stage: 'fails by itself',
      failurePolicy,
      end: () => Promise.reject(new Error('no key')),
      recorded: false,
    },
    {
      stage: 'ends well',
      failurePolicy,
      end: async () => {},
      recorded: true,
    },
    {
      stage: 'stops at an abort of the host',
      failurePolicy,
      end: async (controller: AbortController) => {
        controller.abort();
        controller.signal.throwIfAborted();
      },
      recorded: false,
    },
  ]),
  ({ stage, failurePolicy, end, recorded }) =>
    test(`under ${failurePolicy}, a break during a stage that then ${stage} returns with no error`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const controller = new AbortController();
      const stream = pipelineOf(root.path, [
        making(root.path, 'a', [], async () => {
          await put(root.path, 'made/a', 'a');
          while (!stream.destroyed) await scheduler.yield();
          await end(controller);
        }),
      ]).run({ failurePolicy, signal: controller.signal });

      // Act: an error of the break fails the test.
      for await (const { type } of stream) if (type === 'start') break;

      // Assert
      const locked = (await readdir(root.path)).includes(lockName);
      assert.equal(locked, recorded);
    }),
);

void test.each(
  [
    {
      host: 'breaks out of its loop',
      leave: async (
        stream: EventStream<RunEvent>,
        moment: () => Promise<void>,
      ) => {
        for await (const { type } of stream) {
          if (type !== 'start') continue;
          await moment();
          break;
        }
      },
    },
    {
      host: 'reads the first event and disposes of the stream',
      leave: async (
        stream: EventStream<RunEvent>,
        moment: () => Promise<void>,
      ) => {
        await stream[Symbol.asyncIterator]().next();
        await moment();
        await stream[Symbol.asyncDispose]();
      },
    },
    {
      host: 'finds the first event and disposes of the stream',
      leave: async (
        stream: EventStream<RunEvent>,
        moment: () => Promise<void>,
      ) => {
        await stream.find(() => true);
        await moment();
        await stream[Symbol.asyncDispose]();
      },
    },
    {
      host: 'breaks out of its loop over a stream that it holds with await using',
      leave: async (
        stream: EventStream<RunEvent>,
        moment: () => Promise<void>,
      ) => {
        await using held = stream;
        for await (const { type } of held) {
          if (type !== 'start') continue;
          await moment();
          break;
        }
      },
    },
  ].flatMap(({ host, leave }) =>
    [
      {
        stage: 'fails by itself',
        end: () => Promise.reject(new Error('no key')),
      },
      {
        stage: 'stops at an abort of the host',
        end: async (controller: AbortController) => {
          controller.abort();
          controller.signal.throwIfAborted();
        },
      },
    ].flatMap(({ stage, end }) => [
      { host, leave, stage, end, order: 'before', leavesFirst: true },
      { host, leave, stage, end, order: 'after', leavesFirst: false },
    ]),
  ),
  ({ host, leave, stage, end, order, leavesFirst }) =>
    test(`a host that ${host} ${order} the stage ${stage} gets no error, and no later stage starts`, async () => {
      // Arrange: one of the host and the stage waits for the other.
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const controller = new AbortController();
      const called: string[] = [];
      const stream = pipelineOf(root.path, [
        making(root.path, 'a', [], async () => {
          called.push('a');
          while (leavesFirst && !stream.destroyed) await scheduler.yield();
          await end(controller);
        }),
        making(root.path, 'b', [], async () => {
          called.push('b');
          await put(root.path, 'made/b', 'b');
        }),
      ]).run({ signal: controller.signal });

      // Act: an error of the leave fails the test.
      await leave(stream, async () => {
        while (!leavesFirst && !stream.destroyed) await scheduler.yield();
      });

      // Assert
      assert.deepEqual(called, ['a']);
    }),
);

test(
  'a dispose of a run that has already ended with a lock that cannot be written rejects with that error itself',
  { skip: unwritable },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('incremental-', {
      files,
    });
    const stream = pipelineOf(root.path, [
      making(root.path, 'a', [], async () => {
        await put(root.path, 'made/a', 'a');
        await chmod(root.path, 0o555);
      }),
    ]).run();

    // Act, Assert
    try {
      await stream[Symbol.asyncIterator]().next();
      while (!stream.destroyed) await scheduler.yield();
      await assert.rejects(stream[Symbol.asyncDispose](), { code: 'EACCES' });
    } finally {
      await chmod(root.path, 0o755);
    }
  },
);

test('a host that holds a run with await using and reads it to its end gets the StageFailedError itself', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const stream = pipelineOf(root.path, [
    making(root.path, 'a', [], breaks('no key')),
  ]).run();

  // Act
  const readToEnd = async () => {
    await using held = stream;
    await Array.fromAsync(held);
  };

  // Assert
  await assert.rejects(readToEnd, StageFailedError);
});

test('a host that holds a run with await using and throws in its loop gets its own error', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const stream = pipelineOf(root.path, [
    making(root.path, 'a', [], writes(root.path, 'made/a', 'a')),
  ]).run();
  const mine = new Error('mine');

  // Act
  const throwInLoop = async () => {
    await using held = stream;
    for await (const { type } of held) if (type === 'start') throw mine;
  };

  // Assert
  await assert.rejects(throwInLoop, (error) => error === mine);
});

test(
  'a host that holds a run with await using and throws in its loop gets a SuppressedError of both when the lock cannot be written after the stage',
  { skip: unwritable },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('incremental-', {
      files,
    });
    const stream = pipelineOf(root.path, [
      making(root.path, 'a', [], async () => {
        await put(root.path, 'made/a', 'a');
        while (!stream.destroyed) await scheduler.yield();
        await chmod(root.path, 0o555);
      }),
    ]).run();
    const mine = new Error('mine');

    // Act
    const throwInLoop = async () => {
      await using held = stream;
      for await (const { type } of held) if (type === 'start') throw mine;
    };

    // Assert
    try {
      await assert.rejects(
        throwInLoop,
        (error) =>
          error instanceof SuppressedError &&
          record(error.error)['code'] === 'EACCES' &&
          error.suppressed === mine,
      );
    } finally {
      await chmod(root.path, 0o755);
    }
  },
);

void test.each(
  [
    { order: 'before', leavesFirst: true, hears: 'AbortError' },
    { order: 'after', leavesFirst: false, hears: 'StageFailedError' },
  ],
  ({ order, leavesFirst, hears }) =>
    test(`a dispose ${order} the stage fails, while a loop elsewhere reads the run, gives no error, and the loop ends with ${hears}`, async () => {
      // Arrange: one of the dispose and the stage waits for the other.
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const begun: PromiseWithResolvers<void> = Promise.withResolvers();
      const stream = pipelineOf(root.path, [
        making(root.path, 'a', [], async () => {
          begun.resolve();
          while (leavesFirst && !stream.destroyed) await scheduler.yield();
          throw new Error('no key');
        }),
      ]).run();
      const reading = drain(stream);
      await begun.promise;
      while (!leavesFirst && !stream.destroyed) await scheduler.yield();

      // Act: an error of the dispose fails the test.
      await stream[Symbol.asyncDispose]();
      const { error } = await reading;

      // Assert
      assert.ok(Error.isError(error));
      assert.equal(error.name, hears);
    }),
);

test('a break at the failed event of the last stage returns with no error, though the run has ended with a StagesFailedError', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const stream = pipelineOf(root.path, [
    making(root.path, 'a', [], breaks('no key')),
  ]).run({ failurePolicy: 'keep-going' });

  // Act: an error of the break fails the test.
  for await (const { type } of stream) {
    if (type !== 'failed') continue;
    while (!stream.destroyed) await scheduler.yield();
    break;
  }

  // Assert
  assert.ok(stream.errored instanceof StagesFailedError);
});

test('a break at a done event throws the error of the check of the next stage, whose code module does not parse', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: { ...files, 'code/broken.ts': 'export const = 1;\n' },
  });
  const pipeline = pipelineOf(root.path, [
    making(root.path, 'a', [], writes(root.path, 'made/a', 'a')),
    {
      ...making(root.path, 'broken', [], breaks('never runs')),
      code: [pathToFileURL(join(root.path, 'code/broken.ts'))],
    },
  ]);

  // Act, Assert
  await assert.rejects(async () => {
    for await (const { type } of pipeline.run()) if (type === 'done') break;
  }, SyntaxError);
  assert.deepEqual(Object.keys(await lockStages(root.path)), ['a']);
});

void test.each(
  (
    [
      { at: 'done', failurePolicy: 'stop' },
      { at: 'failed', failurePolicy: 'keep-going' },
    ] as const
  ).flatMap(({ at, failurePolicy }) => [
    {
      host: 'break',
      at,
      failurePolicy,
      starts: 1,
      later: 'end at once',
      stop: async (stream: EventStream<KeepGoingEvent>) => {
        for await (const event of stream) if (event.type === at) break;
      },
    },
    {
      host: 'take(2)',
      at,
      failurePolicy,
      starts: 1,
      later: 'end at once',
      stop: async (stream: EventStream<KeepGoingEvent>) => {
        await stream.take(2).toArray();
      },
    },
    {
      host: 'find()',
      at,
      failurePolicy,
      starts: 2,
      later: 'end once the host left',
      stop: async (stream: EventStream<KeepGoingEvent>) => {
        await stream.find((event: KeepGoingEvent) => event.type === at);
      },
    },
    {
      host: 'filter() for that one event, then take(1),',
      at,
      failurePolicy,
      starts: 8,
      later: 'end at once',
      stop: async (stream: EventStream<KeepGoingEvent>) => {
        await stream
          .filter(
            (event: KeepGoingEvent) =>
              event.type === at && event.stage === 'stage 1',
          )
          .take(1)
          .toArray();
      },
    },
  ]),
  ({ host, at, failurePolicy, starts, later, stop }) =>
    test(`a host that stops a run of eight stages with ${host} at the ${at} event of the first one starts ${starts}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const started: string[] = [];
      const stream = pipelineOf(
        root.path,
        [1, 2, 3, 4, 5, 6, 7, 8].map((place) => {
          const name = `stage ${place}`;
          return making(root.path, name, [], async () => {
            started.push(name);
            // find() leaves while the second stage runs. A stage that ended
            // before it left would let one more start.
            if (later === 'end once the host left' && place > 1)
              while (!stream.destroyed) await scheduler.yield();
            if (at === 'failed' && place === 1) throw new Error('no key');
            await put(root.path, `made/${name}`, name);
          });
        }),
      ).run({ failurePolicy });

      // Act
      await stop(stream);
      await closed(stream);

      // Assert
      assert.equal(started.length, starts);
    }),
);
