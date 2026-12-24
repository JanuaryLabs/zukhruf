import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import canonicalize from 'canonicalize';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import {
  type JsonValue,
  MissingOutputError,
  Pipeline,
  PipelineBusyError,
  type Reason,
  type RunEvent,
  type Stage,
  StageFailedError,
  type StageIdentity,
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
  stream: AsyncIterable<RunEvent>,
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
        version: 2,
        stages: {
          rank: {
            definition: digest('{"depth":1}'),
            modules: { 'code/rank.ts': digest(files['code/rank.ts']) },
            packages: {},
            inputs: { 'corpus/a.txt': digest('a') },
            outputs: { 'runs/rank.txt': digest('ranked') },
          },
          score: {
            definition: digest('null'),
            modules: { 'code/score.ts': digest(files['code/score.ts']) },
            packages: {},
            inputs: { 'runs/rank.txt': digest('ranked') },
            outputs: { 'scores/score.txt': digest('0.5') },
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

// The lock of format 1 for the lock of format 2 that a run wrote: each
// package by the given version.
async function versionedLock(root: string, version: string): Promise<void> {
  const stages = await lockStages(root);
  await put(
    root,
    lockName,
    JSON.stringify({
      version: 1,
      stages: Object.fromEntries(
        Object.entries(stages).map(([name, entry]) => [
          name,
          { ...record(entry), packages: { pkg: version } },
        ]),
      ),
    }),
  );
}

test('a run over a lock of format 1 whose versions are installed skips the stage, and writes the lock of format 2, also for the stage it did not select', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: withPackage,
  });
  const stages = [
    rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
    score(root.path, writes(root.path, 'scores/score.txt', '0.5')),
  ];
  await Array.fromAsync(pipelineOf(root.path, stages).run());
  const written = await lockText(root.path);
  await versionedLock(root.path, '1.0.0');

  // Act
  const events = await Array.fromAsync(
    pipelineOf(root.path, stages).run({ targets: ['rank'] }),
  );

  // Assert
  assert.deepEqual(events, [{ type: 'skip', stage: 'rank' }]);
  assert.equal(await lockText(root.path), written);
});

test('a run over a lock of format 1 with another version runs each stage with a package reason that names both versions', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: withPackage,
  });
  const stages = [
    rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
    score(root.path, writes(root.path, 'scores/score.txt', '0.5')),
  ];
  await Array.fromAsync(pipelineOf(root.path, stages).run());
  const written = await lockText(root.path);
  await versionedLock(root.path, '0.9.0');
  const reasons: Reason[] = [
    {
      kind: 'package',
      name: 'pkg',
      change: 'migrated',
      before: '0.9.0',
      after: '1.0.0',
    },
  ];

  // Act
  const events = await Array.fromAsync(pipelineOf(root.path, stages).run());

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'rank', reasons },
    { type: 'done', stage: 'rank' },
    { type: 'start', stage: 'score', reasons },
    { type: 'done', stage: 'score' },
  ]);
  assert.equal(await lockText(root.path), written);
});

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

test('a stage that a run over a lock of format 1 does not select keeps the version it recorded, so a later plan still names both versions', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: withPackage,
  });
  const stages = [
    rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
    score(root.path, writes(root.path, 'scores/score.txt', '0.5')),
  ];
  await Array.fromAsync(pipelineOf(root.path, stages).run());
  await versionedLock(root.path, '0.9.0');
  await Array.fromAsync(
    pipelineOf(root.path, stages).run({ targets: ['rank'] }),
  );

  // Act
  const plan = await pipelineOf(root.path, stages).plan({
    targets: ['score'],
  });

  // Assert
  assert.equal(record(JSON.parse(await lockText(root.path)))['version'], 2);
  assert.deepEqual(await packagesOf(root.path, 'score'), { pkg: '0.9.0' });
  assert.equal(
    plan.toString(),
    [
      'rank: skip (automatic): up to date',
      'score: run (automatic): package pkg 0.9.0 -> 1.0.0',
    ].join('\n'),
  );
});

test('a run over a lock of format 1 keeps the entry of a stage it does not select whose code does not parse, and migrates the others', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: withPackage,
  });
  const stages = [
    rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
    score(root.path, writes(root.path, 'scores/score.txt', '0.5')),
  ];
  await Array.fromAsync(pipelineOf(root.path, stages).run());
  const migratedRank = await packagesOf(root.path, 'rank');
  await versionedLock(root.path, '1.0.0');
  await put(root.path, 'code/score.ts', 'export const score = ;\n');

  // Act
  const events = await Array.fromAsync(
    pipelineOf(root.path, stages).run({ targets: ['rank'] }),
  );

  // Assert
  assert.deepEqual(events, [{ type: 'skip', stage: 'rank' }]);
  assert.deepEqual(await packagesOf(root.path, 'rank'), migratedRank);
  assert.deepEqual(await packagesOf(root.path, 'score'), { pkg: '1.0.0' });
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

test('a stage that the list no longer declares has no entry after the next write', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  await Array.fromAsync(
    pipelineOf(root.path, [
      rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked')),
      score(root.path, writes(root.path, 'scores/score.txt', '0.5')),
    ]).run(),
  );

  // Act
  await Array.fromAsync(
    pipelineOf(root.path, [
      rank(root.path, writes(root.path, 'runs/rank.txt', 'ranked'), {
        depth: 2,
      }),
    ]).run(),
  );

  // Assert
  assert.deepEqual(Object.keys(await lockStages(root.path)), ['rank']);
});

test('a run never deletes an output: a stage that adds to its folder finds its earlier files', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  const found: string[][] = [];
  const judge = (definition: JsonValue, file: string): Stage => ({
    name: 'judge',
    trigger: 'manual',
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
