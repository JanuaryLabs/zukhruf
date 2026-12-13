import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  type Input,
  LockFileError,
  Pipeline,
  type Reason,
  type Stage,
  UnknownTargetError,
} from './index.ts';

// The files of a stage that ranks a corpus. Its code imports a helper that
// imports a deeper module, a type from a file that does not exist (Node
// erases `import type`), and a package that depends on another package.
const files: Readonly<Record<string, string>> = {
  'code/stage.ts': [
    "import type { Missing } from './missing.ts';",
    "import { helper } from './helper.ts';",
    "import { p } from 'pkg';",
    'export const value: Missing | number = helper + p;',
    '',
  ].join('\n'),
  'code/helper.ts': [
    "import { deep } from './deep.ts';",
    'export const helper = deep;',
    '',
  ].join('\n'),
  'code/deep.ts': 'export const deep = 1;\n',
  'node_modules/pkg/package.json': JSON.stringify({
    name: 'pkg',
    version: '1.0.0',
    type: 'module',
    exports: './index.js',
    dependencies: { dep: '^2.0.0' },
  }),
  'node_modules/pkg/index.js': 'export const p = 1;\n',
  'node_modules/dep/package.json': JSON.stringify({
    name: 'dep',
    version: '2.0.0',
  }),
  'data/in.txt': 'in',
  'corpus/a.jsonl': '{"id":"a"}\n',
  'out/result.txt': 'out',
};

function sha256(content: string): string {
  return `sha256:${hash('sha256', content)}`;
}

// The lock entry that a run of the stage over the files above records, in
// the documented form of the lock (README, "Commit the lock file").
const entry = {
  definition: sha256('{"depth":1,"model":"bm25"}'),
  modules: {
    'code/deep.ts': sha256(files['code/deep.ts']!),
    'code/helper.ts': sha256(files['code/helper.ts']!),
    'code/stage.ts': sha256(files['code/stage.ts']!),
  },
  packages: { dep: '2.0.0', pkg: '1.0.0' },
  inputs: {
    'corpus/a.jsonl': sha256(files['corpus/a.jsonl']!),
    'data/in.txt': sha256('in'),
  },
  outputs: { 'out/result.txt': sha256('out') },
};

async function write(
  root: string,
  written: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [path, content] of Object.entries(written)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

async function writeLock(root: string, lock: unknown): Promise<void> {
  await write(root, { 'incremental.lock.json': JSON.stringify(lock) });
}

function stage(
  root: string,
  name: string,
  declared: {
    readonly inputs?: readonly Input[];
    readonly outputs?: readonly string[];
    readonly trigger?: Stage['trigger'];
    readonly definition?: { readonly [key: string]: number | string };
  } = {},
): Stage {
  return {
    name,
    trigger: declared.trigger ?? 'automatic',
    inputs: declared.inputs ?? [
      'data/in.txt',
      { glob: 'corpus/*.jsonl', exclude: ['corpus/draft-*.jsonl'] },
    ],
    outputs: declared.outputs ?? ['out'],
    definition: declared.definition ?? { model: 'bm25', depth: 1 },
    code: [pathToFileURL(join(root, 'code/stage.ts'))],
    run: () => Promise.reject(new Error(`plan ran "${name}"`)),
  };
}

function pipeline(root: string, stages: readonly Stage[]): Pipeline {
  return new Pipeline({
    root,
    lock: 'incremental.lock.json',
    conditions: [],
    stages,
  });
}

// Runs the stage once with work that writes nothing: its output is in the
// files already. The lock then holds the entry of that run.
async function runOnce(root: string): Promise<void> {
  await pipeline(root, [{ ...stage(root, 'rank'), run: async () => {} }])
    .run()
    .toArray();
}

test('a run records the entry that the hand-written locks below hold', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });

  // Act
  await runOnce(root.path);

  // Assert
  assert.deepEqual(
    JSON.parse(
      await readFile(join(root.path, 'incremental.lock.json'), 'utf8'),
    ),
    { version: 1, stages: { rank: entry } },
  );
});

test('a stage whose lock entry matches its files is skipped', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });
  await runOnce(root.path);

  // Act
  const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

  // Assert
  assert.deepEqual(plan.toJSON(), {
    steps: [{ action: 'skip', stage: 'rank', trigger: 'automatic' }],
  });
});

test('a plan with no lock file says never run and writes nothing', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files,
  });

  // Act
  const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

  // Assert
  assert.deepEqual(plan.steps, [
    {
      action: 'run',
      stage: 'rank',
      trigger: 'automatic',
      reasons: [{ kind: 'never-run' }],
    },
  ]);
  assert.deepEqual((await readdir(root.path)).sort(), [
    'code',
    'corpus',
    'data',
    'node_modules',
    'out',
  ]);
});

void test.each(
  [
    {
      reason: 'never-run: the lock has no entry for the stage',
      lock: { version: 1, stages: {} },
      expected: [{ kind: 'never-run' }],
    },
    {
      reason: 'lock-format: the lock has another format version',
      lock: { version: 2, stages: { rank: entry } },
      expected: [{ kind: 'lock-format', found: 2 }],
    },
    {
      reason: 'definition: the definition has another canonical JSON',
      definition: { depth: 2, model: 'bm25' },
      expected: [{ kind: 'definition' }],
    },
    {
      reason: 'module: an import two levels deep is modified',
      edit: { 'code/deep.ts': 'export const deep = 2;\n' },
      expected: [{ kind: 'module', path: 'code/deep.ts', change: 'modified' }],
    },
    {
      reason: 'module: a new import is new',
      edit: {
        'code/extra.ts': 'export const extra = 1;\n',
        'code/helper.ts': `import './extra.ts';\n${files['code/helper.ts']}`,
      },
      expected: [
        { kind: 'module', path: 'code/extra.ts', change: 'new' },
        { kind: 'module', path: 'code/helper.ts', change: 'modified' },
      ],
    },
    {
      reason: 'package: a package under a package is at another version',
      edit: {
        'node_modules/dep/package.json': JSON.stringify({
          name: 'dep',
          version: '2.1.0',
        }),
      },
      expected: [
        {
          kind: 'package',
          name: 'dep',
          change: 'modified',
          before: '2.0.0',
          after: '2.1.0',
        },
      ],
    },
    {
      reason: 'package: a package the lock does not have is new',
      lock: {
        version: 1,
        stages: { rank: { ...entry, packages: { pkg: '1.0.0' } } },
      },
      expected: [
        { kind: 'package', name: 'dep', change: 'new', version: '2.0.0' },
      ],
    },
    {
      reason: 'package: a package the closure no longer reaches is deleted',
      lock: {
        version: 1,
        stages: {
          rank: { ...entry, packages: { ...entry.packages, old: '0.1.0' } },
        },
      },
      expected: [
        { kind: 'package', name: 'old', change: 'deleted', version: '0.1.0' },
      ],
    },
    {
      reason: 'untracked-code: an import() of an expression',
      edit: {
        'code/deep.ts': `${files['code/deep.ts']}export const load = (name: string) => import(name);\n`,
      },
      expected: [
        { kind: 'module', path: 'code/deep.ts', change: 'modified' },
        {
          kind: 'untracked-code',
          module: 'code/deep.ts',
          specifier: 'name',
          why: 'dynamic',
        },
      ],
    },
    {
      reason: 'untracked-code: a specifier that does not resolve',
      edit: {
        'code/deep.ts': `import 'not-installed';\n${files['code/deep.ts']}`,
      },
      expected: [
        { kind: 'module', path: 'code/deep.ts', change: 'modified' },
        {
          kind: 'untracked-code',
          module: 'code/deep.ts',
          specifier: 'not-installed',
          why: 'unresolved',
        },
      ],
    },
    {
      reason: 'untracked-code: a URL that is not a file',
      edit: {
        'code/deep.ts': `import 'https://example.com/a.js';\n${files['code/deep.ts']}`,
      },
      expected: [
        { kind: 'module', path: 'code/deep.ts', change: 'modified' },
        {
          kind: 'untracked-code',
          module: 'code/deep.ts',
          specifier: 'https://example.com/a.js',
          why: 'not-a-file',
        },
      ],
    },
    {
      reason: 'input: an input file is modified',
      edit: { 'data/in.txt': 'in, edited' },
      expected: [{ kind: 'input', path: 'data/in.txt', change: 'modified' }],
    },
    {
      reason: 'input: an input file is deleted',
      remove: ['data/in.txt'],
      expected: [{ kind: 'input', path: 'data/in.txt', change: 'deleted' }],
    },
    {
      reason: 'input: a glob gains a file',
      edit: { 'corpus/b.jsonl': '{"id":"b"}\n' },
      expected: [{ kind: 'input', path: 'corpus/b.jsonl', change: 'new' }],
    },
    {
      reason: 'output: an output file is modified',
      edit: { 'out/result.txt': 'out, edited' },
      expected: [
        { kind: 'output', path: 'out/result.txt', change: 'modified' },
      ],
    },
    {
      reason: 'output: an output file is deleted',
      remove: ['out/result.txt'],
      expected: [{ kind: 'output', path: 'out/result.txt', change: 'deleted' }],
    },
    {
      reason: 'every reason at once, in the order of the lock entry',
      definition: { depth: 3, model: 'bm25' },
      edit: { 'code/deep.ts': 'export const deep = 3;\n', 'data/in.txt': '!' },
      remove: ['out/result.txt'],
      expected: [
        { kind: 'definition' },
        { kind: 'module', path: 'code/deep.ts', change: 'modified' },
        { kind: 'input', path: 'data/in.txt', change: 'modified' },
        { kind: 'output', path: 'out/result.txt', change: 'deleted' },
      ],
    },
  ] satisfies readonly {
    reason: string;
    lock?: unknown;
    definition?: { readonly [key: string]: number | string };
    edit?: Readonly<Record<string, string>>;
    remove?: readonly string[];
    expected: readonly Reason[];
  }[],
  (row) =>
    test(`a stage is stale with ${row.reason}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      if ('lock' in row) await writeLock(root.path, row.lock);
      else await runOnce(root.path);
      await write(root.path, 'edit' in row ? row.edit : {});
      for (const path of 'remove' in row ? row.remove : [])
        await rm(join(root.path, path));
      const declared =
        'definition' in row ? { definition: row.definition } : {};

      // Act
      const plan = await pipeline(root.path, [
        stage(root.path, 'rank', declared),
      ]).plan();

      // Assert
      assert.deepEqual(plan.steps, [
        {
          action: 'run',
          stage: 'rank',
          trigger: 'automatic',
          reasons: row.expected,
        },
      ]);
    }),
);

void test.each(
  [
    {
      change: 'a file that the glob excludes',
      edit: { 'corpus/draft-1.jsonl': '{"id":"draft"}\n' },
    },
    {
      change: 'a file beside the glob that it does not match',
      edit: { 'corpus/notes.txt': 'notes' },
    },
  ],
  ({ change, edit }) =>
    test(`a stage stays up to date after ${change} is written`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      await runOnce(root.path);
      await write(root.path, edit);

      // Act
      const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

      // Assert
      assert.deepEqual(plan.steps, [
        { action: 'skip', stage: 'rank', trigger: 'automatic' },
      ]);
    }),
);

// Reports another value for a property of the runtime until disposed. No
// operation of the package sets the runtime, so the test sets it in-process.
function reported(holder: object, property: string, value: string): Disposable {
  const original = Object.getOwnPropertyDescriptor(holder, property)!;
  Object.defineProperty(holder, property, { ...original, value });
  return {
    [Symbol.dispose]: () => Object.defineProperty(holder, property, original),
  };
}

void test.each(
  [
    { runtime: "Node's version", property: 'version', value: 'v20.0.0' },
    { runtime: 'the platform', property: 'platform', value: 'aix' },
    { runtime: 'the architecture', property: 'arch', value: 'ppc64' },
  ],
  ({ runtime, property, value }) =>
    test(`a stage stays up to date when ${runtime} differs from the run that wrote the lock`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      await runOnce(root.path);
      using _runtime = reported(process, property, value);

      // Act
      const plan = await pipeline(root.path, [stage(root.path, 'rank')]).plan();

      // Assert
      assert.deepEqual(plan.steps, [
        { action: 'skip', stage: 'rank', trigger: 'automatic' },
      ]);
    }),
);

void test.each(
  [
    {
      runtime: "Node's major version",
      holder: process.versions,
      property: 'node',
      value: '20.0.0',
    },
    {
      runtime: 'the platform',
      holder: process,
      property: 'platform',
      value: 'aix',
    },
  ],
  ({ runtime, holder, property, value }) =>
    test(`a stage that puts ${runtime} in its definition is stale when it changes`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });
      const ranker = () =>
        stage(root.path, 'rank', {
          definition: {
            model: 'bm25',
            node: process.versions.node.split('.')[0]!,
            platform: process.platform,
          },
        });
      await pipeline(root.path, [{ ...ranker(), run: async () => {} }])
        .run()
        .toArray();
      using _runtime = reported(holder, property, value);

      // Act
      const plan = await pipeline(root.path, [ranker()]).plan();

      // Assert
      assert.deepEqual(plan.steps, [
        {
          action: 'run',
          stage: 'rank',
          trigger: 'automatic',
          reasons: [{ kind: 'definition' }],
        },
      ]);
    }),
);

test('a stage that reads its own earlier outputs is stale when one is edited or deleted', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: {
      ...files,
      'judgments/q1.json': '{"q1":1}',
      'judgments/q2.json': '{"q2":0}',
    },
  });
  const judge = stage(root.path, 'judge', {
    trigger: 'manual',
    inputs: ['data/in.txt'],
    outputs: ['judgments'],
  });
  await writeLock(root.path, {
    version: 1,
    stages: {
      judge: {
        ...entry,
        inputs: { 'data/in.txt': sha256('in') },
        outputs: {
          'judgments/q1.json': sha256('{"q1":1}'),
          'judgments/q2.json': sha256('{"q2":0}'),
        },
      },
    },
  });
  await write(root.path, { 'judgments/q1.json': '{"q1":2}' });
  await rm(join(root.path, 'judgments/q2.json'));

  // Act
  const plan = await pipeline(root.path, [judge]).plan({
    targets: ['judge'],
  });

  // Assert
  assert.deepEqual(plan.steps, [
    {
      action: 'run',
      stage: 'judge',
      trigger: 'manual',
      reasons: [
        { kind: 'output', path: 'judgments/q1.json', change: 'modified' },
        { kind: 'output', path: 'judgments/q2.json', change: 'deleted' },
      ],
    },
  ]);
});

test('a stage downstream of one that will run is stale with upstream', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: { ...files, 'scores/s.txt': 'score' },
  });
  const score = stage(root.path, 'score', {
    inputs: ['out/result.txt'],
    outputs: ['scores'],
  });
  await writeLock(root.path, {
    version: 1,
    stages: {
      score: {
        ...entry,
        inputs: { 'out/result.txt': sha256('out') },
        outputs: { 'scores/s.txt': sha256('score') },
      },
    },
  });

  // Act
  const plan = await pipeline(root.path, [
    score,
    stage(root.path, 'rank'),
  ]).plan();

  // Assert
  assert.deepEqual(plan.steps, [
    {
      action: 'run',
      stage: 'rank',
      trigger: 'automatic',
      reasons: [{ kind: 'never-run' }],
    },
    {
      action: 'run',
      stage: 'score',
      trigger: 'automatic',
      reasons: [{ kind: 'upstream', stage: 'rank' }],
    },
  ]);
});

// rank -> judge (manual) -> score, and report beside them.
function evaluation(root: string): Stage[] {
  return [
    stage(root, 'report', { inputs: ['scores'], outputs: ['report.md'] }),
    stage(root, 'score', { inputs: ['judgments'], outputs: ['scores'] }),
    stage(root, 'judge', {
      trigger: 'manual',
      inputs: ['runs'],
      outputs: ['judgments'],
    }),
    stage(root, 'rank', { inputs: ['corpus'], outputs: ['runs'] }),
    stage(root, 'lint', { inputs: ['code'], outputs: ['lint.txt'] }),
  ];
}

void test.each(
  [
    {
      selection:
        'no selection selects every automatic stage and holds each manual one',
      targets: undefined,
      expected: [
        ['rank', 'run'],
        ['judge', 'hold'],
        ['score', 'run'],
        ['report', 'run'],
        ['lint', 'run'],
      ],
    },
    {
      selection:
        'a target selects its automatic upstream, holds a manual one, and not through it',
      targets: ['score'],
      expected: [
        ['judge', 'hold'],
        ['score', 'run'],
      ],
    },
    {
      selection: 'a manual target runs after its automatic upstream',
      targets: ['judge'],
      expected: [
        ['rank', 'run'],
        ['judge', 'run'],
      ],
    },
    {
      selection: 'nothing downstream of a target is selected',
      targets: ['rank'],
      expected: [['rank', 'run']],
    },
  ] satisfies readonly {
    selection: string;
    targets: readonly [string, ...string[]] | undefined;
    expected: readonly (readonly [string, string])[];
  }[],
  ({ selection, targets, expected }) =>
    test(`the selection: ${selection}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files,
      });

      // Act
      const plan = await pipeline(root.path, evaluation(root.path)).plan(
        targets === undefined ? {} : { targets },
      );

      // Assert
      assert.deepEqual(
        plan.steps.map((step) => [step.stage, step.action]),
        expected,
      );
    }),
);

test('a target that names no stage is an UnknownTargetError with the known stages', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-');

  // Act
  const planned = pipeline(root.path, evaluation(root.path)).plan({
    targets: ['rank', 'scor'],
  });

  // Assert
  await assert.rejects(planned, (error) => {
    assert.ok(error instanceof UnknownTargetError);
    assert.equal(error.target, 'scor');
    assert.deepEqual(error.known, ['report', 'score', 'judge', 'rank', 'lint']);
    return true;
  });
});

void test.each(
  [
    { lock: 'not JSON', text: '{"version": 1,' },
    { lock: 'a JSON array', text: '[]' },
    { lock: 'a lock with no stages', text: '{"version":1}' },
    {
      lock: 'a stage entry with a number for a module',
      text: JSON.stringify({
        version: 1,
        stages: { rank: { ...entry, modules: { 'code/stage.ts': 1 } } },
      }),
    },
  ],
  ({ lock, text }) =>
    test(`a plan over ${lock} is a LockFileError`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('incremental-', {
        files: { ...files, 'incremental.lock.json': text },
      });

      // Act
      const planned = pipeline(root.path, [stage(root.path, 'rank')]).plan();

      // Assert
      await assert.rejects(planned, (error) => {
        assert.ok(error instanceof LockFileError);
        assert.equal(error.path, 'incremental.lock.json');
        return true;
      });
    }),
);

test('a plan reads as one line for each step, and as JSON', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('incremental-', {
    files: {
      ...files,
      'judgments/q1.json': '{"q1":1}',
      'runs/rank.txt': 'run',
    },
  });
  await writeLock(root.path, {
    version: 1,
    stages: {
      rank: {
        ...entry,
        inputs: { 'corpus/a.jsonl': entry.inputs['corpus/a.jsonl'] },
        outputs: { 'runs/rank.txt': sha256('run') },
        packages: { dep: '1.9.0', pkg: '1.0.0' },
      },
      judge: {
        ...entry,
        inputs: { 'runs/rank.txt': sha256('run') },
        outputs: { 'judgments/q1.json': sha256('{"q1":1}') },
      },
    },
  });

  // Act
  const plan = await pipeline(root.path, evaluation(root.path)).plan();

  // Assert
  assert.equal(
    plan.toString(),
    [
      'rank: run (automatic): package dep 1.9.0 -> 2.0.0',
      'judge: hold (manual): stale: upstream "rank"',
      'score: run (automatic): never run',
      'report: run (automatic): never run, upstream "score"',
      'lint: run (automatic): never run',
    ].join('\n'),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(plan)), {
    steps: [
      {
        action: 'run',
        stage: 'rank',
        trigger: 'automatic',
        reasons: [
          {
            kind: 'package',
            name: 'dep',
            change: 'modified',
            before: '1.9.0',
            after: '2.0.0',
          },
        ],
      },
      {
        action: 'hold',
        stage: 'judge',
        trigger: 'manual',
        status: {
          state: 'stale',
          reasons: [{ kind: 'upstream', stage: 'rank' }],
        },
      },
      {
        action: 'run',
        stage: 'score',
        trigger: 'automatic',
        reasons: [{ kind: 'never-run' }],
      },
      {
        action: 'run',
        stage: 'report',
        trigger: 'automatic',
        reasons: [{ kind: 'never-run' }, { kind: 'upstream', stage: 'score' }],
      },
      {
        action: 'run',
        stage: 'lint',
        trigger: 'automatic',
        reasons: [{ kind: 'never-run' }],
      },
    ],
  });
});
