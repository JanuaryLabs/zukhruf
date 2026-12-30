import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  lstatSync,
  lutimesSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, relative } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { test } from '@testrig/parameterized';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, NodeCommand } from '@zukhruf/process';

import {
  type Input,
  LockFileError,
  Pipeline,
  PipelineBusyError,
  type PruneEvent,
  type PruneSelection,
  type PruneStep,
  type RemovalPolicy,
  type RunEvent,
  type Stage,
  type StageIdentity,
  UnknownTargetError,
} from './index.ts';

const lockName = 'prune.lock.json';

// The one code module of every stage.
const files = { 'code.ts': 'export const code = 1;\n' };

type Contents = Readonly<Record<string, string>>;

const recorded = { 'out/x.txt': 'x' };
const retainedOutput = { 'kept.txt': 'k' };

async function save(root: string, contents: Contents): Promise<void> {
  for (const [path, content] of Object.entries(contents)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}

// A stage that writes the given files. Its definition is what it writes, so
// it is stale when a test makes it write something else.
function writer(
  root: string,
  name: string,
  removalPolicy: RemovalPolicy,
  contents: Contents,
  declared: {
    readonly inputs?: readonly Input[];
    readonly outputs?: readonly string[];
  } = {},
): Stage {
  return {
    name,
    trigger: 'automatic',
    removalPolicy,
    inputs: declared.inputs ?? [],
    outputs: declared.outputs ?? Object.keys(contents),
    definition: contents,
    code: [pathToFileURL(join(root, 'code.ts'))],
    run: () => save(root, contents),
  };
}

function over(root: string, stages: readonly Stage[]): Pipeline {
  return new Pipeline({ root, lock: lockName, stages });
}

function run(root: string, stages: readonly Stage[]): Promise<RunEvent[]> {
  return Array.fromAsync(over(root, stages).run());
}

function prune(
  root: string,
  stages: readonly Stage[],
  selection: PruneSelection = {},
): Promise<PruneEvent[]> {
  return Array.fromAsync(over(root, stages).prune(selection));
}

async function steps(
  root: string,
  stages: readonly Stage[],
  selection: PruneSelection = {},
): Promise<readonly PruneStep[]> {
  return (await over(root, stages).planPrune(selection)).steps;
}

function text(root: string, path: string): Promise<string> {
  return readFile(join(root, path), 'utf8');
}

type SavedEntry = {
  readonly removalPolicy: string;
  readonly outputs: Contents;
  readonly formerOutputs: Contents;
};

type SavedLock = { readonly stages: Record<string, SavedEntry> };

function isSavedLock(value: unknown): value is SavedLock {
  return typeof value === 'object' && value !== null && 'stages' in value;
}

// The entries of the lock, by stage name.
async function saved(root: string): Promise<SavedLock['stages']> {
  const lock: unknown = JSON.parse(await text(root, lockName));
  assert.ok(isSavedLock(lock));
  return lock.stages;
}

// The files under the root, less the code module and the lock.
async function written(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((path) => path !== 'code.ts' && !path.startsWith(lockName))
    .sort();
}

void test.each(
  [{ policy: 'delete' }, { policy: 'retain' }] as const,
  ({ policy }) =>
    test(`a run keeps the entry and the files of an undeclared ${policy} stage, which is up to date when it is declared again`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      const dense = writer(root.path, 'dense', policy, { 'dense.txt': 'd' });
      await run(root.path, [
        writer(root.path, 'bm25', policy, { 'bm25.txt': 'b' }),
        dense,
      ]);
      const before = await saved(root.path);
      const changed = writer(root.path, 'bm25', policy, { 'bm25.txt': 'b2' });

      // Act
      await run(root.path, [changed]);
      const after = await saved(root.path);
      const back = await run(root.path, [changed, dense]);

      // Assert
      assert.deepEqual(after['dense'], before['dense']);
      assert.equal(await text(root.path, 'dense.txt'), 'd');
      assert.deepEqual(back, [
        { type: 'skip', stage: 'bm25' },
        { type: 'skip', stage: 'dense' },
      ]);
    }),
);

test('planPrune changes no byte of the lock or the files, and prune then does what it listed', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const kept = writer(root.path, 'kept', 'delete', { 'out/kept.txt': 'k' });
  await run(root.path, [
    kept,
    writer(root.path, 'free', 'delete', {
      'out/free-1.txt': '1',
      'out/free-2.txt': '2',
    }),
    writer(root.path, 'paid', 'retain', { 'out/paid.txt': 'p' }),
  ]);
  await save(root.path, { 'out/free-2.txt': '2, edited' });
  const lock = await text(root.path, lockName);
  const before = await written(root.path);

  // Act
  const plan = await over(root.path, [kept]).planPrune();
  const lockAfterPlan = await text(root.path, lockName);
  const filesAfterPlan = await written(root.path);
  const events = await prune(root.path, [kept]);

  // Assert
  const expected: readonly PruneStep[] = [
    {
      stage: 'free',
      entry: 'keep',
      policy: 'delete',
      files: [
        { action: 'delete', path: 'out/free-1.txt' },
        { action: 'leave', path: 'out/free-2.txt', why: 'modified' },
      ],
    },
    {
      stage: 'paid',
      entry: 'keep',
      policy: 'retain',
      retained: ['out/paid.txt'],
    },
  ];
  assert.deepEqual(plan.steps, expected);
  assert.deepEqual(JSON.parse(JSON.stringify(plan)), { steps: expected });
  assert.equal(lockAfterPlan, lock);
  assert.deepEqual(filesAfterPlan, before);
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'free',
      file: { action: 'delete', path: 'out/free-1.txt' },
    },
    {
      type: 'file',
      stage: 'free',
      file: { action: 'leave', path: 'out/free-2.txt', why: 'modified' },
    },
    { type: 'retain', stage: 'paid' },
  ]);
  assert.deepEqual(await written(root.path), [
    'out/free-2.txt',
    'out/kept.txt',
    'out/paid.txt',
  ]);
});

test('a prune plan reads as one line for each file and one for each entry that goes', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'a/1.txt': '1', 'a/2.txt': '2' }),
    writer(root.path, 'b', 'delete', { 'b.txt': 'b' }),
    writer(root.path, 'c', 'retain', { 'c.txt': 'c' }, { inputs: ['a/2.txt'] }),
  ]);
  await save(root.path, { 'a/1.txt': 'edited' });

  // Act
  const plan = await over(root.path, []).planPrune();

  // Assert
  assert.equal(
    plan.toString(),
    [
      'a: leave "a/1.txt": modified',
      'a: leave "a/2.txt": used by "c"',
      'b: delete "b.txt"',
      'b: forget',
      'c: retain "c.txt"',
    ].join('\n'),
  );
});

void test.each(
  [
    { when: 'before its next run', runsFirst: false },
    { when: 'after its next run', runsFirst: true },
  ],
  ({ when, runsFirst }) =>
    test(`a prune ${when} deletes the output that a declared stage dropped, and no other`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [
        writer(root.path, 'score', 'delete', {
          'scores/bm25.txt': 'b',
          'scores/dense.txt': 'd',
        }),
      ]);
      const fewer = [
        writer(root.path, 'score', 'delete', { 'scores/bm25.txt': 'b' }),
      ];
      if (runsFirst) await run(root.path, fewer);
      const planned = await steps(root.path, fewer);

      // Act
      const events = await prune(root.path, fewer);
      const left = await written(root.path);
      await run(root.path, fewer);

      // Assert
      const file = { action: 'delete', path: 'scores/dense.txt' };
      assert.deepEqual(planned, [
        { stage: 'score', entry: 'keep', policy: 'delete', files: [file] },
      ]);
      assert.deepEqual(events, [{ type: 'file', stage: 'score', file }]);
      assert.deepEqual(left, ['scores/bm25.txt']);
      const { score } = await saved(root.path);
      assert.deepEqual(Object.keys(score?.outputs ?? {}), ['scores/bm25.txt']);
      assert.deepEqual(score?.formerOutputs, {});
      assert.deepEqual(await steps(root.path, fewer), []);
    }),
);

test("a dropped output of a declared stage goes under the policy of its declaration, not under the lock's", async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'score', 'delete', { 'a.txt': 'a', 'b.txt': 'b' }),
  ]);

  // Act
  const events = await prune(root.path, [
    writer(root.path, 'score', 'retain', { 'a.txt': 'a' }),
  ]);

  // Assert
  assert.deepEqual(events, [{ type: 'retain', stage: 'score' }]);
  assert.deepEqual(await written(root.path), ['a.txt', 'b.txt']);
});

test('a run takes over each former output that is on the disk; an edit or a deletion of one makes no stage stale and changes no identity', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'score', 'delete', {
      'a.txt': 'a',
      'b.txt': 'b',
      'c.txt': 'c',
      'd.txt': 'd',
    }),
  ]);
  const before = await saved(root.path);
  await rm(join(root.path, 'd.txt'));
  const identities: StageIdentity[] = [];
  const fewer: Stage = {
    ...writer(root.path, 'score', 'delete', { 'a.txt': 'a' }),
    run: async ({ identity }) => {
      identities.push(identity);
      await save(root.path, { 'a.txt': 'a' });
    },
  };

  // Act
  await run(root.path, [fewer]);
  const taken = await saved(root.path);
  await save(root.path, { 'b.txt': 'b, edited' });
  await rm(join(root.path, 'c.txt'));
  const second = await run(root.path, [fewer]);
  await rm(join(root.path, 'a.txt'));
  await run(root.path, [fewer]);
  const last = await saved(root.path);

  // Assert
  const { 'b.txt': b, 'c.txt': c } = before['score']?.outputs ?? {};
  assert.deepEqual(taken['score']?.formerOutputs, { 'b.txt': b, 'c.txt': c });
  assert.deepEqual(second, [{ type: 'skip', stage: 'score' }]);
  assert.deepEqual(last['score']?.formerOutputs, { 'b.txt': b });
  assert.equal(identities.length, 2);
  assert.equal(identities[0]?.kind, 'tracked');
  assert.deepEqual(identities[1], identities[0]);
});

test('a former output that the stage lists again is an output again', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const both = [
    writer(root.path, 'score', 'delete', { 'a.txt': 'a', 'b.txt': 'b' }),
  ];
  await run(root.path, both);
  await run(root.path, [
    writer(root.path, 'score', 'delete', { 'a.txt': 'a' }),
  ]);

  // Act
  await run(root.path, both);

  // Assert
  const { score } = await saved(root.path);
  assert.deepEqual(Object.keys(score?.outputs ?? {}), ['a.txt', 'b.txt']);
  assert.deepEqual(score?.formerOutputs, {});
  assert.deepEqual(await steps(root.path, both), []);
});

test('a file that another undeclared stage read stays with its record when only its own stage is pruned, and a later prune of all deletes it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'a.txt': 'a' }),
    writer(root.path, 'b', 'delete', { 'b.txt': 'b' }, { inputs: ['a.txt'] }),
  ]);

  // Act
  const first = await prune(root.path, [], { targets: ['a'] });
  const between = await saved(root.path);
  const second = await prune(root.path, []);

  // Assert
  assert.deepEqual(first, [
    {
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path: 'a.txt', why: 'used', by: 'b' },
    },
  ]);
  assert.deepEqual(Object.keys(between), ['a', 'b']);
  assert.deepEqual(second, [
    { type: 'file', stage: 'a', file: { action: 'delete', path: 'a.txt' } },
    { type: 'forget', stage: 'a' },
    { type: 'file', stage: 'b', file: { action: 'delete', path: 'b.txt' } },
    { type: 'forget', stage: 'b' },
  ]);
  assert.deepEqual(await written(root.path), []);
  assert.deepEqual(await saved(root.path), {});
});

test('a retain stage keeps its files and its entry, also as a target; when a person deleted the files, only a prune that names it drops the entry', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'paid', 'retain', { 'paid.txt': 'p' }),
  ]);
  const entries = await saved(root.path);

  // Act
  const all = await prune(root.path, []);
  const named = await prune(root.path, [], { targets: ['paid'] });
  const kept = await written(root.path);
  await rm(join(root.path, 'paid.txt'));
  const allAbsent = await prune(root.path, []);
  const afterAll = await saved(root.path);
  const planned = await steps(root.path, [], { targets: ['paid'] });
  const namedAbsent = await prune(root.path, [], { targets: ['paid'] });

  // Assert
  assert.deepEqual(all, [{ type: 'retain', stage: 'paid' }]);
  assert.deepEqual(named, [{ type: 'retain', stage: 'paid' }]);
  assert.deepEqual(kept, ['paid.txt']);
  assert.deepEqual(allAbsent, []);
  assert.deepEqual(afterAll, entries);
  assert.deepEqual(planned, [
    { stage: 'paid', entry: 'forget', policy: 'retain', retained: [] },
  ]);
  assert.deepEqual(namedAbsent, [{ type: 'forget', stage: 'paid' }]);
  assert.deepEqual(await saved(root.path), {});
});

test('a declared retain stage drops the record of a former output that a person deleted, only when a prune names it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'paid', 'retain', { 'a.txt': 'a', 'b.txt': 'b' }),
  ]);
  const fewer = [writer(root.path, 'paid', 'retain', { 'a.txt': 'a' })];
  await run(root.path, fewer);
  await rm(join(root.path, 'b.txt'));

  // Act
  await prune(root.path, fewer);
  const afterAll = await saved(root.path);
  const events = await prune(root.path, fewer, { targets: ['paid'] });
  const afterNamed = await saved(root.path);

  // Assert
  assert.deepEqual(Object.keys(afterAll['paid']?.formerOutputs ?? {}), [
    'b.txt',
  ]);
  assert.deepEqual(events, []);
  assert.deepEqual(afterNamed['paid']?.formerOutputs, {});
});

test('a file that a glob of an undeclared retain stage matched stays, and one that only a glob or an input folder of a declared stage matches is deleted', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const report = writer(
    root.path,
    'report',
    'delete',
    { 'report.md': '#' },
    { inputs: [{ glob: 'scores/*.txt' }, 'folder'] },
  );
  await run(root.path, [
    writer(root.path, 'dense', 'delete', {
      'folder/dense.txt': 'f',
      'runs/dense.txt': 'd',
      'scores/dense.txt': 's',
    }),
    writer(
      root.path,
      'judge',
      'retain',
      { 'judged.txt': 'j' },
      { inputs: [{ glob: 'runs/*.txt' }] },
    ),
    report,
  ]);

  // Act
  const events = await prune(root.path, [report]);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'dense',
      file: { action: 'delete', path: 'folder/dense.txt' },
    },
    {
      type: 'file',
      stage: 'dense',
      file: {
        action: 'leave',
        path: 'runs/dense.txt',
        why: 'used',
        by: 'judge',
      },
    },
    {
      type: 'file',
      stage: 'dense',
      file: { action: 'delete', path: 'scores/dense.txt' },
    },
    { type: 'retain', stage: 'judge' },
  ]);
  assert.deepEqual(Object.keys(await saved(root.path)), [
    'dense',
    'judge',
    'report',
  ]);
});

test('a file that a declared stage names as an input path, or writes inside an output folder, stays', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'old', 'delete', { 'in.txt': 'i', 'out/a.txt': 'a' }),
  ]);
  const declared = [
    writer(
      root.path,
      'reader',
      'delete',
      { 'r.txt': 'r' },
      { inputs: ['in.txt'] },
    ),
    writer(root.path, 'folder', 'delete', {}, { outputs: ['out'] }),
  ];

  // Act
  const events = await prune(root.path, declared);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'old',
      file: { action: 'leave', path: 'in.txt', why: 'used', by: 'reader' },
    },
    {
      type: 'file',
      stage: 'old',
      file: { action: 'leave', path: 'out/a.txt', why: 'used', by: 'folder' },
    },
  ]);
  assert.deepEqual(Object.keys(await saved(root.path)), ['old']);
});

test('a modified file stays with its record, and the record goes at the next prune after a person deleted the file', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'old', 'delete', { 'a.txt': 'a' })]);
  await save(root.path, { 'a.txt': 'a, edited' });

  // Act
  const first = await prune(root.path, []);
  const between = await saved(root.path);
  await rm(join(root.path, 'a.txt'));
  const second = await prune(root.path, []);

  // Assert
  assert.deepEqual(first, [
    {
      type: 'file',
      stage: 'old',
      file: { action: 'leave', path: 'a.txt', why: 'modified' },
    },
  ]);
  assert.deepEqual(Object.keys(between), ['old']);
  assert.deepEqual(second, [{ type: 'forget', stage: 'old' }]);
  assert.deepEqual(await saved(root.path), {});
});

void test.each(
  [{ policy: 'delete' }, { policy: 'retain' }] as const,
  ({ policy }) =>
    test(`the entry of a renamed ${policy} stage stays until the new name has run, and then goes while the file stays`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [
        writer(root.path, 'old', policy, { 'a.txt': 'a' }),
      ]);
      const renamed = [writer(root.path, 'new', policy, { 'a.txt': 'a' })];

      // Act
      await prune(root.path, renamed, { targets: ['old'] });
      const before = await saved(root.path);
      await run(root.path, renamed);
      const events = await prune(root.path, renamed, { targets: ['old'] });

      // Assert
      assert.deepEqual(Object.keys(before), ['old']);
      assert.deepEqual(events.at(-1), { type: 'forget', stage: 'old' });
      assert.deepEqual(Object.keys(await saved(root.path)), ['new']);
      assert.deepEqual(await written(root.path), ['a.txt']);
    }),
);

void test.each(
  [
    { bytes: 'other bytes', first: 'before', listedBy: 'b' },
    { bytes: 'the same bytes', first: 'now', listedBy: 'a' },
  ],
  ({ bytes, first, listedBy }) =>
    test(`a file that two undeclared stages record with ${bytes} is deleted once when both are pruned`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [
        writer(root.path, 'a', 'delete', { 'x.txt': first }),
      ]);
      await run(root.path, [
        writer(root.path, 'b', 'delete', { 'x.txt': 'now' }),
      ]);
      const planned = await steps(root.path, []);

      // Act
      const events = await prune(root.path, []);

      // Assert
      const file = { action: 'delete', path: 'x.txt' };
      assert.deepEqual(
        planned,
        ['a', 'b'].map((stage) => ({
          stage,
          entry: 'forget',
          policy: 'delete',
          files: stage === listedBy ? [file] : [],
        })),
      );
      assert.deepEqual(
        events.filter((event) => event.type === 'file'),
        [{ type: 'file', stage: listedBy, file }],
      );
      assert.deepEqual(await written(root.path), []);
      assert.deepEqual(await saved(root.path), {});
    }),
);

test('a target with nothing to prune is an UnknownTargetError that lists the prunable stages, also at a second prune of a forgotten stage', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const kept = writer(root.path, 'kept', 'delete', { 'kept.txt': 'k' });
  await run(root.path, [
    kept,
    writer(root.path, 'free', 'delete', { 'free.txt': 'f' }),
    writer(root.path, 'paid', 'retain', { 'paid.txt': 'p' }),
  ]);
  const refusal =
    (target: string, known: readonly string[]) =>
    (error: unknown): true => {
      assert.ok(error instanceof UnknownTargetError);
      assert.equal(error.target, target);
      assert.deepEqual(error.known, known);
      assert.match(error.message, /prunable/);
      return true;
    };

  // Act, Assert
  await assert.rejects(
    steps(root.path, [kept], { targets: ['kept'] }),
    refusal('kept', ['free', 'paid']),
  );
  await assert.rejects(
    prune(root.path, [kept], { targets: ['free', 'nope'] }),
    refusal('nope', ['free', 'paid']),
  );
  assert.deepEqual(await written(root.path), [
    'free.txt',
    'kept.txt',
    'paid.txt',
  ]);
  await prune(root.path, [kept], { targets: ['free'] });
  await assert.rejects(
    prune(root.path, [kept], { targets: ['free'] }),
    refusal('free', ['paid']),
  );
});

test('a prune of a target leaves each other prunable stage as it is', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'a.txt': 'a' }),
    writer(root.path, 'b', 'delete', { 'b.txt': 'b' }),
  ]);

  // Act
  await prune(root.path, [], { targets: ['b'] });

  // Assert
  assert.deepEqual(await written(root.path), ['a.txt']);
  assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
});

test('a changed policy is in the lock after a run that skips every stage, also for a stage it does not select, and decides the prune once the stage is gone', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const both = (policy: RemovalPolicy) => [
    writer(root.path, 'a', policy, { 'a.txt': 'a' }),
    writer(root.path, 'b', policy, { 'b.txt': 'b' }),
  ];
  await run(root.path, both('delete'));

  // Act
  const events = await Array.fromAsync(
    over(root.path, both('retain')).run({ targets: ['a'] }),
  );
  const entries = await saved(root.path);
  const pruned = await prune(root.path, []);

  // Assert
  assert.deepEqual(events, [{ type: 'skip', stage: 'a' }]);
  assert.equal(entries['a']?.removalPolicy, 'retain');
  assert.equal(entries['b']?.removalPolicy, 'retain');
  assert.deepEqual(pruned, [
    { type: 'retain', stage: 'a' },
    { type: 'retain', stage: 'b' },
  ]);
});

test('a prune that is aborted between two files leaves each record and each file it did not reach, and the next prune completes it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'a.txt': 'a' }),
    writer(root.path, 'b', 'delete', { 'b/1.txt': '1', 'b/2.txt': '2' }),
    writer(root.path, 'c', 'delete', { 'c.txt': 'c' }),
  ]);
  const controller = new AbortController();
  const { signal } = controller;
  const seen: PruneEvent[] = [];

  // Act
  const aborted = (async () => {
    for await (const event of over(root.path, []).prune({ signal })) {
      seen.push(event);
      if (event.type === 'file' && event.file.path === 'b/1.txt')
        controller.abort();
    }
  })();
  await assert.rejects(aborted, (error) => error === signal.reason);
  const left = await written(root.path);
  const entries = await saved(root.path);
  const rest = await prune(root.path, []);

  // Assert
  assert.deepEqual(
    seen.map((event) => [event.type, event.stage]),
    [
      ['file', 'a'],
      ['forget', 'a'],
      ['file', 'b'],
    ],
  );
  assert.deepEqual(left, ['b/2.txt', 'c.txt']);
  assert.deepEqual(Object.keys(entries), ['b', 'c']);
  assert.deepEqual(Object.keys(entries['b']?.outputs ?? {}), [
    'b/1.txt',
    'b/2.txt',
  ]);
  assert.deepEqual(
    rest.map((event) => [event.type, event.stage]),
    [
      ['file', 'b'],
      ['forget', 'b'],
      ['file', 'c'],
      ['forget', 'c'],
    ],
  );
  assert.deepEqual(await written(root.path), []);
  assert.deepEqual(await saved(root.path), {});
});

test('a prune that is aborted at a file that stays gives no event for the next file that stays', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'a/1.txt': '1', 'a/2.txt': '2' }),
  ]);
  await save(root.path, { 'a/1.txt': 'edited', 'a/2.txt': 'edited' });
  const controller = new AbortController();
  const { signal } = controller;
  const seen: PruneEvent[] = [];

  // Act
  const aborted = (async () => {
    for await (const event of over(root.path, []).prune({ signal })) {
      seen.push(event);
      controller.abort();
    }
  })();

  // Assert
  await assert.rejects(aborted, (error) => error === signal.reason);
  assert.deepEqual(seen, [
    {
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path: 'a/1.txt', why: 'modified' },
    },
  ]);
});

test('a prune whose signal is aborted before it starts deletes nothing', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', { 'a.txt': 'a' })]);
  const lock = await text(root.path, lockName);
  const signal = AbortSignal.abort();

  // Act
  const aborted = Array.fromAsync(over(root.path, []).prune({ signal }));

  // Assert
  await assert.rejects(aborted, (error) => error === signal.reason);
  assert.deepEqual(await written(root.path), ['a.txt']);
  assert.equal(await text(root.path, lockName), lock);
});

test('a prune waits for the host at each event: a host that stops at a file has lost no file after it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'a/1.txt': '1', 'a/2.txt': '2' }),
  ]);

  // Act: the turns of the event loop give a prune that reads ahead the time
  // to delete the second file.
  for await (const event of over(root.path, []).prune()) {
    for (let turn = 0; turn < 100; turn++) await setImmediate();
    if (event.type === 'file') break;
  }

  // Assert
  assert.deepEqual(await written(root.path), ['a/2.txt']);
  assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
});

test('a break in the for await of a prune frees the file lock before the next statement, 100 times', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const stages = [
    writer(root.path, 'a', 'delete', { 'a/1.txt': '1', 'a/2.txt': '2' }),
  ];
  const pipeline = over(root.path, []);
  const outcomes: PromiseSettledResult<PruneEvent[]>[] = [];

  // Act: both prunes are in one function. An async function around the first
  // one gives a lock that is freed too late the time to be free.
  for (let time = 0; time < 100; time++) {
    await run(root.path, stages);
    for await (const { type } of pipeline.prune()) if (type === 'file') break;
    outcomes.push(
      ...(await Promise.allSettled([Array.fromAsync(pipeline.prune())])),
    );
  }

  // Assert
  const rest = {
    status: 'fulfilled',
    value: [
      { type: 'file', stage: 'a', file: { action: 'delete', path: 'a/2.txt' } },
      { type: 'forget', stage: 'a' },
    ],
  };
  assert.equal(outcomes.length, 100);
  for (const outcome of outcomes) assert.deepEqual(outcome, rest);
});

test('a destroy() of a prune before its first event deletes nothing, and the file lock is free when the stream emits close, 50 times', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const contents = { 'a/1.txt': '1', 'a/2.txt': '2', 'a/3.txt': '3' };
  const stages = [writer(root.path, 'a', 'delete', contents)];
  const pipeline = over(root.path, []);
  const outcomes: unknown[] = [];

  // Act: a listener of close starts the next prune, so a lock that is freed
  // any later is busy.
  for (let time = 0; time < 50; time++) {
    await run(root.path, stages);
    const events: unknown[] = [];
    const next = Promise.withResolvers<PruneEvent[]>();
    const stream = pipeline.prune();
    stream.on('data', (event) => {
      events.push(event);
    });
    stream.once('close', () => {
      next.resolve(Array.fromAsync(pipeline.prune()));
    });
    await setImmediate();
    stream.destroy();
    outcomes.push({ events, next: await next.promise });
  }

  // Assert: the next prune still finds each file.
  const next = [
    ...Object.keys(contents).map((path) => ({
      type: 'file',
      stage: 'a',
      file: { action: 'delete', path },
    })),
    { type: 'forget', stage: 'a' },
  ];
  assert.deepEqual(
    outcomes,
    Array.from({ length: 50 }, () => ({ events: [], next })),
  );
});

const hostError = new Error('the host is done');

void test.each(
  [
    { way: 'destroy()', selection: {}, error: undefined },
    {
      way: 'destroy() beside a signal that does not abort',
      selection: { signal: new AbortController().signal },
      error: undefined,
    },
    { way: 'destroy(error)', selection: {}, error: hostError },
  ],
  ({ way, selection, error }) =>
    test(`a ${way} after the first file of a prune costs no file without an event, and the next prune completes it`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [
        writer(root.path, 'a', 'delete', {
          'a/1.txt': '1',
          'a/2.txt': '2',
          'a/3.txt': '3',
        }),
      ]);
      const pipeline = over(root.path, []);
      const events: unknown[] = [];
      const errors: unknown[] = [];
      const next = Promise.withResolvers<PruneEvent[]>();
      const stream = pipeline.prune(selection);
      stream.on('data', (event) => {
        events.push(event);
      });
      stream.on('error', (reason) => {
        errors.push(reason);
      });
      stream.once('close', () => {
        next.resolve(Array.fromAsync(pipeline.prune()));
      });

      // Act: one turn after the event the prune reads the second file.
      await once(stream, 'data');
      await setImmediate();
      stream.destroy(error);
      const rest = await next.promise;

      // Assert
      assert.deepEqual(events, [
        {
          type: 'file',
          stage: 'a',
          file: { action: 'delete', path: 'a/1.txt' },
        },
      ]);
      assert.deepEqual(errors, error === undefined ? [] : [error]);
      assert.deepEqual(rest, [
        {
          type: 'file',
          stage: 'a',
          file: { action: 'delete', path: 'a/2.txt' },
        },
        {
          type: 'file',
          stage: 'a',
          file: { action: 'delete', path: 'a/3.txt' },
        },
        { type: 'forget', stage: 'a' },
      ]);
    }),
);

test("a prune is a stream with Node's operators, whose iteration types each event", async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', { 'a.txt': 'a' })]);
  const unknownTypes: string[] = [];

  // Act
  const taken: unknown = await over(root.path, []).prune().take(1).toArray();
  for await (const event of over(root.path, []).prune()) {
    // @ts-expect-error a prune gives no event of this type
    if (event.type === 'deleted') unknownTypes.push('deleted');
  }

  // Assert
  assert.deepEqual(taken, [
    { type: 'file', stage: 'a', file: { action: 'delete', path: 'a.txt' } },
  ]);
  assert.deepEqual(unknownTypes, []);
});

test('a prune during a run is a PipelineBusyError', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const outcomes: PromiseSettledResult<unknown>[] = [];

  // Act
  await run(root.path, [
    {
      ...writer(root.path, 'a', 'delete', { 'a.txt': 'a' }),
      run: async () => {
        outcomes.push(...(await Promise.allSettled([prune(root.path, [])])));
        await save(root.path, { 'a.txt': 'a' });
      },
    },
  ]);

  // Assert
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]?.status, 'rejected');
  assert.ok(outcomes[0].reason instanceof PipelineBusyError);
  assert.equal(
    outcomes[0].reason.message,
    `Another run or prune holds the file lock ${lockName}.lock: wait until it ends, then run again`,
  );
});

const emptyEntry = {
  removalPolicy: 'delete',
  definition: 'sha256:0',
  modules: {},
  packages: {},
  inputs: {},
  outputs: {},
  formerOutputs: {},
};

void test.each(
  [
    { lock: 'a lock of format 1', content: { version: 1, stages: {} } },
    {
      lock: 'a lock of format 2, from before the removal policy',
      content: { version: 2, stages: {} },
    },
    {
      lock: 'a recorded output that goes through ".."',
      content: {
        version: 3,
        stages: { a: { ...emptyEntry, outputs: { '../a.txt': 'sha256:0' } } },
      },
    },
    {
      lock: 'a recorded former output that is absolute',
      content: {
        version: 3,
        stages: {
          a: { ...emptyEntry, formerOutputs: { '/tmp/a.txt': 'sha256:0' } },
        },
      },
    },
    {
      lock: 'an entry with an unknown removal policy',
      content: {
        version: 3,
        stages: { a: { ...emptyEntry, removalPolicy: 'keep' } },
      },
    },
    {
      lock: 'an entry with no former outputs',
      content: {
        version: 3,
        stages: { a: { ...emptyEntry, formerOutputs: undefined } },
      },
    },
  ],
  ({ lock, content }) =>
    test(`${lock} is a LockFileError in plan, planPrune, run and prune, and the lock stays`, async () => {
      // Arrange
      const lockText = JSON.stringify(content);
      await using root = await new TemporaryFiles().directory('prune-', {
        files: { ...files, [lockName]: lockText },
      });
      const stages = [writer(root.path, 'b', 'delete', { 'b.txt': 'b' })];

      // Act
      const outcomes = [
        ...(await Promise.allSettled([over(root.path, stages).plan()])),
        ...(await Promise.allSettled([over(root.path, stages).planPrune()])),
        ...(await Promise.allSettled([run(root.path, stages)])),
        ...(await Promise.allSettled([prune(root.path, stages)])),
      ];

      // Assert
      for (const outcome of outcomes) {
        assert.equal(outcome.status, 'rejected');
        assert.ok(outcome.reason instanceof LockFileError);
        assert.equal(outcome.reason.path, lockName);
      }
      assert.equal(await text(root.path, lockName), lockText);
      assert.deepEqual(await written(root.path), []);
    }),
);

test('a prune deletes only the recorded files of an output folder, and leaves the folder', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(
      root.path,
      'judge',
      'delete',
      { 'judgments/q1.json': '1', 'emptied/q2.json': '2' },
      { outputs: ['judgments', 'emptied'] },
    ),
  ]);
  await save(root.path, { 'judgments/notes.txt': 'mine' });

  // Act
  const events = await prune(root.path, []);

  // Assert
  assert.deepEqual(events.at(-1), { type: 'forget', stage: 'judge' });
  assert.deepEqual(await written(root.path), ['judgments/notes.txt']);
  assert.ok((await stat(join(root.path, 'emptied'))).isDirectory());
});

test('a recorded file whose path is a folder now, or is under a file now, counts as absent', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { x: 'x', 'y/1.txt': '1' }),
  ]);
  await rm(join(root.path, 'x'));
  await rm(join(root.path, 'y'), { recursive: true });
  await save(root.path, { 'x/mine.txt': 'mine', y: 'mine' });

  // Act
  const events = await prune(root.path, []);

  // Assert
  assert.deepEqual(events, [{ type: 'forget', stage: 'a' }]);
  assert.deepEqual(await written(root.path), ['x/mine.txt', 'y']);
});

// Plans and runs a prune of every stage in a process of its own. An open that
// waits for the writer of a pipe holds a thread, and a process with such a
// thread cannot exit, so only a process that the test can kill may do it.
function pruneIn(root: string): NodeCommand {
  return new NodeCommand(
    `
    import { Pipeline } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const pipeline = new Pipeline({
      root: ${JSON.stringify(root)},
      lock: ${JSON.stringify(lockName)},
      stages: [],
    });
    const { steps } = await pipeline.planPrune();
    const events = await Array.fromAsync(pipeline.prune());
    process.stdout.write(JSON.stringify({ steps, events }));
  `,
    { name: 'prune', env: process.env, clock: globalThis },
  );
}

test('a recorded file whose path is a named pipe now counts as absent, and no call waits for a writer', async (t) => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', { 'x.txt': 'x' })]);
  const pipe = join(root.path, 'x.txt');
  await rm(pipe);
  await new Command('mkfifo', [pipe], {
    env: process.env,
    clock: globalThis,
  }).run();

  // Act
  const completed = await pruneIn(root.path).run({ signal: t.signal });

  // Assert
  assert.equal(completed.exitCode, 0, completed.output);
  assert.deepEqual(JSON.parse(completed.stdout), {
    steps: [{ stage: 'a', entry: 'forget', policy: 'delete', files: [] }],
    events: [{ type: 'forget', stage: 'a' }],
  });
  assert.ok((await stat(pipe)).isFIFO());
});

test('a recorded file whose path is a unix socket now counts as absent', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', { 'x.txt': 'x' })]);
  const socket = join(root.path, 'x.txt');
  await rm(socket);
  await using server = createServer();
  await once(server.listen(socket), 'listening');

  // Act
  const planned = await steps(root.path, []);
  const events = await prune(root.path, []);

  // Assert
  assert.deepEqual(planned, [
    { stage: 'a', entry: 'forget', policy: 'delete', files: [] },
  ]);
  assert.deepEqual(events, [{ type: 'forget', stage: 'a' }]);
  assert.ok((await stat(socket)).isSocket());
});

test(
  'a recorded file whose open is refused ends both calls with that error, and keeps its record',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'chmod does not refuse a read on Windows or for root'
        : false,
  },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [writer(root.path, 'a', 'delete', { 'x.txt': 'x' })]);
    const before = await text(root.path, lockName);
    await chmod(join(root.path, 'x.txt'), 0o000);

    // Act, Assert
    await assert.rejects(steps(root.path, []), { code: 'EACCES' });
    await assert.rejects(prune(root.path, []), { code: 'EACCES' });
    assert.equal(await text(root.path, lockName), before);
    assert.deepEqual(await written(root.path), ['x.txt']);
  },
);

// Prunes every stage in a process that gets a SIGKILL where the prune would
// delete the first file that it holds. No signal of the caller reaches a prune
// there, so the process replaces its own unlink.
async function killPrune(root: string): Promise<void> {
  const { signal } = await new NodeCommand(
    `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { unlink } = fs.promises;
    fs.promises.unlink = (path) =>
      path.includes('.prune-')
        ? process.kill(process.pid, 'SIGKILL')
        : unlink(path);
    syncBuiltinESMExports();
    const { Pipeline } = await import(${JSON.stringify(new URL('./index.ts', import.meta.url).href)});
    const pipeline = new Pipeline({
      root: ${JSON.stringify(root)},
      lock: ${JSON.stringify(lockName)},
      stages: [],
    });
    await Array.fromAsync(pipeline.prune());
  `,
    { name: 'killed prune', env: process.env, clock: globalThis },
  ).run();
  assert.equal(signal, 'SIGKILL');
}

async function heldFiles(root: string): Promise<string[]> {
  const paths = await readdir(root, { recursive: true });
  return paths.filter((path) => path.includes('.prune-')).sort();
}

// The path of the one file that a killed prune held.
async function heldByKilledPrune(root: string): Promise<string> {
  await killPrune(root);
  const held = await heldFiles(root);
  assert.equal(held.length, 1);
  return held.join();
}

test('a file that a killed prune held is listed under its held name and deleted by the next prune, also when that one is killed too', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'out/x.txt': 'x' }),
  ]);
  const first = await heldByKilledPrune(root.path);
  const second = await heldByKilledPrune(root.path);

  // Act
  const planned = await steps(root.path, []);
  const events = await prune(root.path, []);

  // Assert
  const file = { action: 'delete', path: second };
  assert.notEqual(second, first);
  assert.deepEqual(planned, [
    { stage: 'a', entry: 'forget', policy: 'delete', files: [file] },
  ]);
  assert.deepEqual(events, [
    { type: 'file', stage: 'a', file },
    { type: 'forget', stage: 'a' },
  ]);
  assert.deepEqual(await written(root.path), []);
});

test('a file that a killed prune held is no input of a stage that reads its folder, and no output of a stage that writes there, also when a folder has its name', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const declared = [
    writer(
      root.path,
      'd',
      'delete',
      { 'out/d.txt': 'd' },
      { outputs: ['out'] },
    ),
    writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['out'] }),
    writer(
      root.path,
      'c',
      'delete',
      { c: 'c' },
      { inputs: [{ glob: 'out/.*' }] },
    ),
  ];
  await run(root.path, declared);
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'out/x.txt': 'x' }),
  ]);
  const held = await heldByKilledPrune(root.path);

  // Act
  const besideFile = await run(root.path, declared);
  await rm(join(root.path, held));
  await save(root.path, { [`${held}/mine.txt`]: 'mine' });
  const besideFolder = await run(root.path, declared);

  // Assert
  const skips = [
    { type: 'skip', stage: 'd' },
    { type: 'skip', stage: 'b' },
    { type: 'skip', stage: 'c' },
  ];
  assert.deepEqual(besideFile, skips);
  assert.deepEqual(besideFolder, skips);
});

void test.each(
  [
    {
      kind: 'file with other bytes',
      put: (held: string) => writeFile(held, 'mine'),
    },
    {
      kind: 'folder',
      put: async (held: string) => {
        await rm(held);
        await mkdir(held);
        await writeFile(join(held, 'mine.txt'), 'mine');
      },
    },
  ],
  ({ kind, put }) =>
    test(`a held ${kind} stays as modified with its record, until a person deletes it`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [
        writer(root.path, 'a', 'delete', { 'out/x.txt': 'x' }),
      ]);
      const path = await heldByKilledPrune(root.path);
      await put(join(root.path, path));

      // Act
      const planned = await steps(root.path, []);
      const events = await prune(root.path, []);
      const recorded = Object.keys(await saved(root.path));
      await rm(join(root.path, path), { recursive: true });
      const afterwards = await prune(root.path, []);

      // Assert
      const file = { action: 'leave', path, why: 'modified' };
      assert.deepEqual(planned, [
        { stage: 'a', entry: 'keep', policy: 'delete', files: [file] },
      ]);
      assert.deepEqual(events, [{ type: 'file', stage: 'a', file }]);
      assert.deepEqual(recorded, ['a']);
      assert.deepEqual(afterwards, [{ type: 'forget', stage: 'a' }]);
    }),
);

test('a dropped output that a killed prune held keeps its record when its stage runs, and the next prune deletes it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'x.txt': 'x', 'y.txt': 'y' }),
  ]);
  const path = await heldByKilledPrune(root.path);
  const declared = [writer(root.path, 'a', 'delete', { 'y.txt': 'y' })];
  await run(root.path, declared);

  // Act
  const events = await prune(root.path, declared);

  // Assert
  assert.deepEqual(events, [
    { type: 'file', stage: 'a', file: { action: 'delete', path } },
  ]);
  assert.deepEqual(await written(root.path), ['y.txt']);
  assert.deepEqual((await saved(root.path))['a']?.formerOutputs, {});
});

test('a held file of a stage that is a retain stage by now stays with its record, also as a target', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'x.txt': 'x', 'y.txt': 'y' }),
  ]);
  const path = await heldByKilledPrune(root.path);
  const declared = [writer(root.path, 'a', 'retain', { 'y.txt': 'y' })];
  await run(root.path, declared);

  // Act
  const planned = await steps(root.path, declared, { targets: ['a'] });
  const events = await prune(root.path, declared, { targets: ['a'] });

  // Assert
  assert.deepEqual(planned, [
    { stage: 'a', entry: 'keep', policy: 'retain', retained: [path] },
  ]);
  assert.deepEqual(events, [{ type: 'retain', stage: 'a' }]);
  assert.deepEqual(await written(root.path), [path, 'y.txt']);
  assert.deepEqual(
    await steps(root.path, declared, { targets: ['a'] }),
    planned,
  );
});

void test.each(
  [{ stays: 'a declared' }, { stays: 'an undeclared' }] as const,
  ({ stays }) =>
    test(`a held file whose recorded path ${stays} retain stage has as an output stays as used, and that stage lists it`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      const paid = { 'out/x.txt': 'paid' };
      await run(root.path, [writer(root.path, 'a', 'delete', paid)]);
      await run(root.path, [writer(root.path, 'b', 'delete', paid)]);
      const path = await heldByKilledPrune(root.path);
      const renamed: Stage = {
        ...writer(root.path, 'b', 'retain', paid),
        trigger: 'manual',
      };
      await run(root.path, [renamed]);
      const stages = stays === 'a declared' ? [renamed] : [];

      // Act
      const planned = await steps(root.path, stages);
      const events = await prune(root.path, stages);

      // Assert
      const file = { action: 'leave', path, why: 'used', by: 'b' };
      assert.deepEqual(planned, [
        { stage: 'a', entry: 'forget', policy: 'delete', files: [file] },
        { stage: 'b', entry: 'keep', policy: 'retain', retained: [path] },
      ]);
      assert.deepEqual(events, [
        { type: 'file', stage: 'a', file },
        { type: 'forget', stage: 'a' },
        { type: 'retain', stage: 'b' },
      ]);
      assert.equal(await text(root.path, path), 'paid');
      assert.deepEqual(Object.keys(await saved(root.path)), ['b']);
    }),
);

void test.each(
  [
    {
      use: 'an input that is a link to its recorded name',
      declares: { inputs: ['in'] },
      arrange: (root: string) => symlink('out/x.txt', join(root, 'in')),
    },
    {
      use: 'an input that is a link to its held name',
      declares: { inputs: ['in'] },
      arrange: (root: string, held: string) => symlink(held, join(root, 'in')),
    },
    {
      use: 'an input that is an absolute link to its recorded name',
      declares: { inputs: ['in'] },
      arrange: (root: string) =>
        symlink(join(root, 'out/x.txt'), join(root, 'in')),
    },
    {
      use: 'an input whose link goes through a linked folder and then up',
      declares: { inputs: ['in'] },
      arrange: async (root: string) => {
        await mkdir(join(root, 'out/deep'));
        await symlink('out/deep', join(root, 'sub'));
        await symlink('sub/../x.txt', join(root, 'in'));
      },
    },
    {
      use: 'an input that is a hard link to it',
      declares: { inputs: ['in'] },
      arrange: (root: string, held: string) =>
        link(join(root, held), join(root, 'in')),
    },
    {
      use: 'an output that is a link to its held name',
      declares: { outputs: ['best'] },
      arrange: (root: string, held: string) =>
        symlink(held, join(root, 'best')),
    },
    {
      use: 'an output that is a link through a linked folder and then up, to the folder that holds it',
      declares: { outputs: ['best'] },
      arrange: async (root: string) => {
        await mkdir(join(root, 'out/deep'));
        await symlink('out/deep', join(root, 'sub'));
        await symlink('sub/..', join(root, 'best'));
      },
    },
    {
      use: 'an output whose name differs from its recorded name in letter case only',
      declares: { outputs: ['out/X.TXT'] },
      arrange: () => Promise.resolve(),
    },
  ],
  ({ use, declares, arrange }) =>
    test(`a held file stays as used when a declared retain stage has ${use}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
      const path = await heldByKilledPrune(root.path);
      await arrange(root.path, path);
      const declared = [
        writer(root.path, 'b', 'retain', { 'b.txt': 'b' }, declares),
      ];

      // Act
      const planned = await steps(root.path, declared);
      const events = await prune(root.path, declared);

      // Assert
      const file = { action: 'leave', path, why: 'used', by: 'b' };
      assert.deepEqual(planned, [
        { stage: 'a', entry: 'keep', policy: 'delete', files: [file] },
      ]);
      assert.deepEqual(events, [{ type: 'file', stage: 'a', file }]);
      assert.equal(await text(root.path, path), 'x');
    }),
);

test('a held file stays as used when an undeclared retain stage recorded a link to its held name', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
  const path = await heldByKilledPrune(root.path);
  await run(root.path, [
    {
      ...writer(root.path, 'b', 'retain', {}, { outputs: ['best'] }),
      run: () => symlink(path, join(root.path, 'best')),
    },
  ]);

  // Act
  const events = await prune(root.path, []);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path, why: 'used', by: 'b' },
    },
    { type: 'retain', stage: 'b' },
  ]);
  assert.equal(await text(root.path, 'best'), 'x');
});

test('an input that led through a held link still uses that link and the file that the link leads to', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    {
      ...writer(
        root.path,
        'a',
        'delete',
        {},
        { outputs: ['out/link', 'out/x.txt'] },
      ),
      run: async () => {
        await save(root.path, recorded);
        await symlink('x.txt', join(root.path, 'out/link'));
      },
    },
  ]);
  const path = await heldByKilledPrune(root.path);
  await symlink('out/link', join(root.path, 'in'));
  const declared = [
    writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['in'] }),
  ];

  // Act
  const events = await prune(root.path, declared);

  // Assert
  assert.deepEqual(
    events,
    [path, 'out/x.txt'].map((each) => ({
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path: each, why: 'used', by: 'b' },
    })),
  );
  assert.equal(await readlink(join(root.path, path)), 'x.txt');
  assert.equal(await text(root.path, 'out/x.txt'), 'x');
});

test('an input that led through a held link of a stage that is no target uses the file of the target that the link leads to', async () => {
  // Arrange: the prune takes "link" first, so the killed one holds the link.
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'target', 'delete', recorded)]);
  await run(root.path, [
    {
      ...writer(root.path, 'link', 'delete', {}, { outputs: ['latest'] }),
      run: () => symlink('out/x.txt', join(root.path, 'latest')),
    },
  ]);
  const held = await heldByKilledPrune(root.path);
  const declared = [
    writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['latest'] }),
  ];

  // Act
  const events = await prune(root.path, declared, { targets: ['target'] });

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'target',
      file: { action: 'leave', path: 'out/x.txt', why: 'used', by: 'b' },
    },
  ]);
  assert.equal(await text(root.path, held), 'x');
});

test('an input whose way comes back to itself only through a held link uses that link', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await save(root.path, { in: 'mine' });
  await run(root.path, [
    {
      ...writer(root.path, 'a', 'delete', {}, { outputs: ['link'] }),
      run: () => symlink('in', join(root.path, 'link')),
    },
  ]);
  const path = await heldByKilledPrune(root.path);
  await rm(join(root.path, 'in'));
  await symlink('link', join(root.path, 'in'));

  // Act
  const events = await prune(root.path, [
    writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['in'] }),
  ]);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path, why: 'used', by: 'b' },
    },
  ]);
  assert.equal(await readlink(join(root.path, path)), 'in');
});

void test.each(
  [
    { use: 'input', what: 'a loop of links', leadsTo: 'there', code: 'ELOOP' },
    { use: 'output', what: 'a loop of links', leadsTo: 'there', code: 'ELOOP' },
    {
      use: 'input',
      what: 'a link to a name too long for the disk',
      leadsTo: 'n'.repeat(300),
      code: 'ENAMETOOLONG',
    },
    {
      use: 'output',
      what: 'a link to a name too long for the disk',
      leadsTo: 'n'.repeat(300),
      code: 'ENAMETOOLONG',
    },
  ],
  ({ use, what, leadsTo, code }) =>
    test(`a declared ${use} that is ${what} ends a prune before it deletes anything`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
      const before = await text(root.path, lockName);
      await symlink(leadsTo, join(root.path, 'here'));
      await symlink('here', join(root.path, 'there'));
      const declared = [
        writer(
          root.path,
          'b',
          'delete',
          { b: 'b' },
          use === 'input' ? { inputs: ['here'] } : { outputs: ['here'] },
        ),
      ];

      // Act, Assert
      await assert.rejects(steps(root.path, declared), { code });
      await assert.rejects(prune(root.path, declared), { code });
      assert.equal(await text(root.path, 'out/x.txt'), 'x');
      assert.equal(await text(root.path, lockName), before);
    }),
);

test(
  'an input in a folder that the process may not enter ends a prune before it deletes anything',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'chmod does not close a folder on Windows or for root'
        : false,
  },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
    const declared = [
      writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['shut/in'] }),
    ];
    await save(root.path, { 'shut/in': 'in' });
    await chmod(join(root.path, 'shut'), 0o444);
    try {
      // Act, Assert
      await assert.rejects(steps(root.path, declared), { code: 'EACCES' });
      await assert.rejects(prune(root.path, declared), { code: 'EACCES' });
      assert.equal(await text(root.path, 'out/x.txt'), 'x');
    } finally {
      await chmod(join(root.path, 'shut'), 0o755);
    }
  },
);

test('a disk that gives no inode number ends a prune before it deletes anything', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
  // No such disk is at hand, so the process replaces its own stat and lstat.
  const pruning = new NodeCommand(
    `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    for (const name of ['stat', 'lstat']) {
      const read = fs.promises[name];
      fs.promises[name] = async (path, options) => {
        const stats = await read(path, options);
        if (typeof stats?.ino === 'bigint') stats.ino = 0n;
        return stats;
      };
    }
    syncBuiltinESMExports();
    const { Pipeline } = await import(${JSON.stringify(new URL('./index.ts', import.meta.url).href)});
    const pipeline = new Pipeline({
      root: ${JSON.stringify(root.path)},
      lock: ${JSON.stringify(lockName)},
      stages: [],
    });
    await Array.fromAsync(pipeline.prune()).catch(({ name, message }) =>
      console.log(name, message),
    );
  `,
    { name: 'prune with no inode', env: process.env, clock: globalThis },
  );

  // Act
  const { stdout } = await pruning.run();

  // Assert
  assert.match(
    stdout,
    /^FileIdentityError The file system gives no device or inode number for/,
  );
  assert.equal(await text(root.path, 'out/x.txt'), 'x');
  assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
});

// 'café' in Latin-1: a name that is not UTF-8.
const latin1 = Buffer.from('caf\xe9', 'latin1');

function latin1In(folder: string): Buffer {
  return Buffer.concat([Buffer.from(join(folder, '/')), latin1]);
}

const anyBytes = {
  skip:
    process.platform === 'linux'
      ? false
      : 'the disk of macOS and of Windows holds no name that is not UTF-8',
};

// `at` is where the root leads to in the folder with the decoded name. The last
// root names that folder itself, by the string that the other roots resolve to.
void test.each(
  [
    { working: 'work', root: `'.'`, at: '' },
    { working: 'work/sub', root: `'.'`, at: 'sub' },
    { working: 'work/sub', root: `'out'`, at: 'sub/out' },
    { working: 'work/sub', root: `'..'`, at: '' },
    { working: 'work/sub', root: `'../plain'`, at: 'plain' },
    { working: 'work/sub', root: 'decoded', at: '' },
  ],
  ({ working, root, at }) =>
    test(
      `a prune with the root ${root} from ${working}, at or under a folder whose name is not UTF-8, deletes nothing in the folder beside it with the decoded name`,
      anyBytes,
      async () => {
        // Arrange
        await using parent = await new TemporaryFiles().directory('prune-', {});
        const decoded = join(await realpath(parent.path), latin1.toString());
        const other = join(decoded, at);
        await save(other, files);
        await run(other, [writer(other, 'a', 'delete', recorded)]);
        await mkdir(latin1In(parent.path));
        await symlink(latin1, join(parent.path, 'work'));
        await mkdir(join(parent.path, 'work/sub'));

        // Act
        const completed = await new NodeCommand(
          `
          import { Pipeline } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
          const decoded = ${JSON.stringify(decoded)};
          process.chdir(${JSON.stringify(join(parent.path, working))});
          try {
            await Array.fromAsync(new Pipeline({
              root: ${root},
              lock: ${JSON.stringify(lockName)},
              stages: [],
            }).prune());
          } catch (error) {
            process.stdout.write(error.name);
          }
        `,
          { name: 'prune', env: process.env, clock: globalThis },
        ).run();

        // Assert
        assert.equal(completed.exitCode, 0, completed.output);
        assert.equal(completed.stdout, 'DiskNameError');
        assert.equal(await text(other, 'out/x.txt'), 'x');
        assert.deepEqual(Object.keys(await saved(other)), ['a']);
      },
    ),
);

void test.each(
  [
    { file: 'a recorded file', held: false },
    { file: 'a held file', held: true },
  ],
  ({ file, held }) =>
    test(
      `an input that leads to ${file} through a name that is not UTF-8 uses it, and the prune deletes each other file`,
      anyBytes,
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory('prune-', {
          files,
        });
        await run(root.path, [
          writer(root.path, 'a', 'delete', { ...recorded, 'p/y.txt': 'y' }),
        ]);
        const path = held ? await heldByKilledPrune(root.path) : 'out/x.txt';
        await symlink(latin1, join(root.path, 'in'));
        await symlink('out/x.txt', latin1In(root.path));
        const declared = [
          writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['in'] }),
        ];

        // Act
        const planned = await steps(root.path, declared);
        const events = await prune(root.path, declared);

        // Assert
        const fates = [
          { action: 'leave', path, why: 'used', by: 'b' },
          { action: 'delete', path: 'p/y.txt' },
        ];
        assert.deepEqual(planned, [
          { stage: 'a', entry: 'keep', policy: 'delete', files: fates },
        ]);
        assert.deepEqual(
          events,
          fates.map((file) => ({ type: 'file', stage: 'a', file })),
        );
        assert.deepEqual(await written(root.path), [path]);
        assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
      },
    ),
);

test(
  'a declared output that leads to a folder through a name that is not UTF-8 uses each file in the folder',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
    await symlink(latin1, join(root.path, 'best'));
    await symlink('out', latin1In(root.path));

    // Act
    const events = await prune(root.path, [
      writer(root.path, 'b', 'delete', {}, { outputs: ['best'] }),
    ]);

    // Assert
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 'a',
        file: { action: 'leave', path: 'out/x.txt', why: 'used', by: 'b' },
      },
    ]);
    assert.equal(await text(root.path, 'out/x.txt'), 'x');
  },
);

test(
  'a recorded output of an undeclared retain stage that leads to a file through a name that is not UTF-8 uses it',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [
      writer(root.path, 'a', 'delete', recorded),
      {
        ...writer(root.path, 'b', 'retain', {}, { outputs: ['best'] }),
        run: async () => {
          await symlink('out/x.txt', latin1In(root.path));
          await symlink(latin1, join(root.path, 'best'));
        },
      },
    ]);

    // Act
    const events = await prune(root.path, []);

    // Assert
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 'a',
        file: { action: 'leave', path: 'out/x.txt', why: 'used', by: 'b' },
      },
      { type: 'retain', stage: 'b' },
    ]);
    assert.equal(await text(root.path, 'best'), 'x');
  },
);

test(
  'an input that leads through a name that is not UTF-8 does not use the file with the decoded name',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files: { ...files, 'mine.txt': 'mine' },
    });
    const decoded = latin1.toString();
    await run(root.path, [
      writer(root.path, 'a', 'delete', { [decoded]: 'x' }),
    ]);
    await symlink(latin1, join(root.path, 'in'));
    await symlink('mine.txt', latin1In(root.path));

    // Act
    const events = await prune(root.path, [
      writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['in'] }),
    ]);

    // Assert
    assert.deepEqual(events, [
      { type: 'file', stage: 'a', file: { action: 'delete', path: decoded } },
      { type: 'forget', stage: 'a' },
    ]);
    assert.deepEqual(await written(root.path), ['mine.txt']);
  },
);

test(
  'an input that leads to a recorded file through an absolute link whose text is not UTF-8 uses it',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
    await symlink(latin1In(root.path), join(root.path, 'in'));
    await symlink('out/x.txt', latin1In(root.path));

    // Act
    const events = await prune(root.path, [
      writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['in'] }),
    ]);

    // Assert
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 'a',
        file: { action: 'leave', path: 'out/x.txt', why: 'used', by: 'b' },
      },
    ]);
    assert.equal(await text(root.path, 'in'), 'x');
  },
);

test(
  'an input that leads to a recorded file through two folders, one whose name is not UTF-8 and one with the decoded name, uses it',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
    const inDecoded = join(root.path, latin1.toString(), 'link');
    const inLatin1 = Buffer.concat([latin1In(root.path), Buffer.from('/link')]);
    await mkdir(dirname(inDecoded));
    await mkdir(latin1In(root.path));
    await symlink(inDecoded, join(root.path, 'in'));
    await symlink(inLatin1, inDecoded);
    await symlink('../out/x.txt', inLatin1);

    // Act
    const events = await prune(root.path, [
      writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['in'] }),
    ]);

    // Assert
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 'a',
        file: { action: 'leave', path: 'out/x.txt', why: 'used', by: 'b' },
      },
    ]);
    assert.equal(await text(root.path, 'in'), 'x');
  },
);

test(
  'a recorded link to a folder is used when an input goes through it, also after an input through the folder beside it whose name is not UTF-8 and reads alike',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files: { ...files, 'v2/f': 'f' },
    });
    const decoded = latin1.toString();
    await run(root.path, [
      writer(root.path, 'a', 'delete', { [decoded]: 'old' }),
    ]);
    await rm(join(root.path, decoded));
    await symlink('v2', join(root.path, decoded));
    const inLatin1 = Buffer.concat([latin1, Buffer.from('/f')]);
    await mkdir(latin1In(root.path));
    await writeFile(
      Buffer.concat([Buffer.from(join(root.path, '/')), inLatin1]),
      'g',
    );
    await symlink(inLatin1, join(root.path, 'first'));

    // Act
    const events = await prune(root.path, [
      writer(
        root.path,
        'b',
        'delete',
        { b: 'b' },
        { inputs: ['first', `${decoded}/f`] },
      ),
    ]);

    // Assert
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 'a',
        file: { action: 'leave', path: decoded, why: 'used', by: 'b' },
      },
    ]);
    assert.equal(await readlink(join(root.path, decoded)), 'v2');
  },
);

test(
  'a recorded link whose text is not UTF-8 goes with its deleted target',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    const out = join(root.path, 'out');
    await run(root.path, [
      {
        ...writer(
          root.path,
          'a',
          'delete',
          {},
          { outputs: ['out/x.txt', 'out/z'] },
        ),
        run: async () => {
          await save(root.path, recorded);
          await symlink('x.txt', latin1In(out));
          await symlink(latin1, join(out, 'z'));
        },
      },
    ]);

    // Act
    const events = await prune(root.path, []);

    // Assert
    assert.deepEqual(events, [
      ...['out/x.txt', 'out/z'].map((path) => ({
        type: 'file',
        stage: 'a',
        file: { action: 'delete', path },
      })),
      { type: 'forget', stage: 'a' },
    ]);
    assert.deepEqual(await readdir(out, { encoding: 'buffer' }), [latin1]);
    assert.deepEqual(await saved(root.path), {});
  },
);

test(
  'a recorded link to a missing file whose name is not UTF-8 stays when the prune deleted the file with the decoded name',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    const decoded = latin1.toString();
    await run(root.path, [
      {
        ...writer(root.path, 'a', 'delete', {}, { outputs: [decoded, 'z'] }),
        run: async () => {
          await save(root.path, { [decoded]: 'x' });
          await writeFile(latin1In(root.path), 'x');
          await symlink(latin1, join(root.path, 'z'));
        },
      },
    ]);
    await rm(latin1In(root.path));

    // Act
    const events = await prune(root.path, []);

    // Assert
    assert.deepEqual(events, [
      { type: 'file', stage: 'a', file: { action: 'delete', path: decoded } },
      {
        type: 'file',
        stage: 'a',
        file: { action: 'leave', path: 'z', why: 'modified' },
      },
    ]);
    assert.deepEqual(
      await readlink(join(root.path, 'z'), { encoding: 'buffer' }),
      latin1,
    );
    assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
  },
);

test(
  'a recorded module in a folder whose name is not UTF-8 stays as modified while a declared stage imports it',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files: { ...files, 'user.ts': "import './out/x.ts';\n" },
    });
    await mkdir(latin1In(root.path));
    await symlink(latin1, join(root.path, 'out'));
    const user: Stage = {
      ...writer(root.path, 'b', 'delete', { b: 'b' }),
      code: [pathToFileURL(join(root.path, 'user.ts'))],
    };
    await assert.rejects(
      run(root.path, [
        writer(root.path, 'a', 'delete', { 'out/x.ts': files['code.ts'] }),
        user,
      ]),
      { name: 'DiskNameError' },
    );

    // Act
    const planned = await over(root.path, [user]).planPrune();
    const events = await prune(root.path, [user]);

    // Assert
    assert.equal(planned.toString(), 'a: leave "out/x.ts": modified');
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 'a',
        file: { action: 'leave', path: 'out/x.ts', why: 'modified' },
      },
    ]);
    assert.equal(await text(root.path, 'out/x.ts'), files['code.ts']);
    assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
  },
);

test(
  'a run records no stage that imports, through a recorded link, a module whose name is not UTF-8, also beside a file with the decoded name',
  anyBytes,
  async () => {
    // Arrange
    const module = Buffer.concat([latin1, Buffer.from('.ts')]);
    await using root = await new TemporaryFiles().directory('prune-', {
      files: {
        ...files,
        'user.ts': "import './out/latest.ts';\n",
        [`lib/${module.toString()}`]: files['code.ts'],
      },
    });
    await writeFile(
      Buffer.concat([Buffer.from(join(root.path, 'lib/')), module]),
      files['code.ts'],
    );
    const latest = join(root.path, 'out/latest.ts');
    const maker: Stage = {
      ...writer(root.path, 'a', 'delete', {}, { outputs: ['out/latest.ts'] }),
      run: async () => {
        await mkdir(dirname(latest));
        await symlink(Buffer.concat([Buffer.from('../lib/'), module]), latest);
      },
    };
    const user: Stage = {
      ...writer(root.path, 'b', 'delete', { b: 'b' }),
      code: [pathToFileURL(join(root.path, 'user.ts'))],
    };

    // Act, Assert
    await assert.rejects(run(root.path, [maker, user]), {
      name: 'DiskNameError',
      shown: join(root.path, 'lib', module.toString()),
    });
    assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
  },
);

// Makes `out` a link to a folder whose name is not UTF-8, and puts a folder
// beside it whose name is what Node decodes that name to, with a file in it.
async function outBehindLatin1(root: string, file: string): Promise<string> {
  await rename(join(root, 'out'), latin1In(root));
  await symlink(latin1, join(root, 'out'));
  const decoded = join(latin1.toString(), file);
  await save(root, { [decoded]: 'x' });
  return decoded;
}

void test.each(
  [
    { use: 'no stage uses the file', inputs: [] },
    { use: 'a declared stage reads the file', inputs: ['out/x.txt'] },
  ],
  ({ use, inputs }) =>
    test(
      `a prune deletes no file of the folder whose name is the decoded one, when a recorded file is in a folder whose name is not UTF-8 and ${use}`,
      anyBytes,
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory('prune-', {
          files,
        });
        await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
        const decoded = await outBehindLatin1(root.path, 'x.txt');
        const declared = [
          writer(root.path, 'b', 'delete', { b: 'b' }, { inputs }),
        ];

        // Act
        const events = await prune(root.path, declared);

        // Assert
        assert.deepEqual(events, [
          {
            type: 'file',
            stage: 'a',
            file: { action: 'leave', path: 'out/x.txt', why: 'modified' },
          },
        ]);
        assert.equal(await text(root.path, decoded), 'x');
        assert.equal(await text(root.path, 'out/x.txt'), 'x');
        assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
      },
    ),
);

test(
  'a held file in a folder whose name is not UTF-8 stays as modified with its record',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
    const held = await heldByKilledPrune(root.path);
    await outBehindLatin1(root.path, basename(held));

    // Act
    const events = await prune(root.path, []);

    // Assert
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 'a',
        file: { action: 'leave', path: held, why: 'modified' },
      },
    ]);
    assert.equal(await text(root.path, held), 'x');
    assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
  },
);

test('a held file stays as used when a stage has its path with a lone surrogate, which the disk writes as U+FFFD', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'out/\ufffd': 'x' }),
  ]);
  const held = await heldByKilledPrune(root.path);
  const declared = [
    writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['out/\ud800'] }),
  ];

  // Act
  const events = await prune(root.path, declared);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path: held, why: 'used', by: 'b' },
    },
  ]);
  assert.equal(await text(root.path, held), 'x');
});

test('a held file whose path was recorded with a lone surrogate stays on the disk when a declared stage has the output U+FFFD and another file has that name by now', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(
      root.path,
      'a',
      'delete',
      { '\ufffd': 'x' },
      { outputs: ['\ud800'] },
    ),
  ]);
  const held = await heldByKilledPrune(root.path);
  await writeFile(join(root.path, '\ufffd'), 'mine');
  const declared = [writer(root.path, 'b', 'delete', { '\ufffd': 'b' })];

  // Act
  const events = await prune(root.path, declared);

  // Assert: the other file is at the recorded path, so it is listed too.
  assert.deepEqual(
    events,
    ['\ud800', held].map((path) => ({
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path, why: 'used', by: 'b' },
    })),
  );
  assert.equal(await text(root.path, held), 'x');
});

test('a use whose folder does not exist keeps no held file', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
  const path = await heldByKilledPrune(root.path);
  await symlink('no/where/x.txt', join(root.path, 'in'));

  // Act
  const events = await prune(root.path, [
    writer(
      root.path,
      'b',
      'retain',
      { 'new/x.txt': 'x' },
      { inputs: ['in', 'none/x.txt'] },
    ),
  ]);

  // Assert
  assert.deepEqual(events, [
    { type: 'file', stage: 'a', file: { action: 'delete', path } },
    { type: 'forget', stage: 'a' },
  ]);
  assert.deepEqual(await written(root.path), []);
});

void test.each(
  [
    { reads: true, action: 'leave' },
    { reads: false, action: 'delete' },
  ] as const,
  ({ reads, action }) =>
    test(`a prune decides "${action}" for each of two held files that had one name, when ${reads ? 'a' : 'no'} declared stage reads that name`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      const old = [writer(root.path, 'a', 'delete', recorded)];
      await run(root.path, old);
      await heldByKilledPrune(root.path);
      await run(root.path, old);
      await killPrune(root.path);
      const declared = [
        writer(
          root.path,
          'b',
          'delete',
          { b: 'b' },
          { inputs: reads ? ['out/x.txt'] : [] },
        ),
      ];
      const held = await heldFiles(root.path);

      // Act
      const events = await prune(root.path, declared);

      // Assert
      assert.equal(held.length, 2);
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === 'file' ? [[event.file.action, event.file.path]] : [],
        ),
        held.map((path) => [action, path]),
      );
      assert.deepEqual(await heldFiles(root.path), reads ? held : []);
    }),
);

test("a person's file whose name has the form of a held name, and that no record names, is not listed and stays", async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
  const path = await heldByKilledPrune(root.path);
  // The hash in the name is that of `x.txt`, which no entry records in the root.
  const mine = basename(path);
  await save(root.path, { [mine]: 'x' });

  // Act
  const events = await prune(root.path, []);

  // Assert
  assert.deepEqual(events, [
    { type: 'file', stage: 'a', file: { action: 'delete', path } },
    { type: 'forget', stage: 'a' },
  ]);
  assert.deepEqual(await written(root.path), [mine]);
});

test('a held file stays as used when a declared stage has its recorded path, where a link to another file is now', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const contents = { 'x.txt': 'x' };
  await run(root.path, [writer(root.path, 'a', 'delete', contents)]);
  const path = await heldByKilledPrune(root.path);
  await save(root.path, { 'mine.txt': 'mine' });
  await symlink('mine.txt', join(root.path, 'x.txt'));

  // Act
  const events = await prune(root.path, [
    writer(root.path, 'b', 'retain', contents),
  ]);

  // Assert
  assert.deepEqual(
    events,
    ['x.txt', path].map((each) => ({
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path: each, why: 'used', by: 'b' },
    })),
  );
  assert.equal(await text(root.path, path), 'x');
});

test('a held file of a stage that is declared again is listed at each prune and stays as used, also when the stage has run', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const declared = [writer(root.path, 'a', 'delete', { 'out/x.txt': 'x' })];
  await run(root.path, declared);
  const path = await heldByKilledPrune(root.path);

  // Act
  const beforeRun = await prune(root.path, declared);
  await run(root.path, declared);
  const planned = await steps(root.path, declared, { targets: ['a'] });
  const afterRun = await prune(root.path, declared, { targets: ['a'] });

  // Assert
  const file = { action: 'leave', path, why: 'used', by: 'a' };
  assert.deepEqual(beforeRun, [{ type: 'file', stage: 'a', file }]);
  assert.deepEqual(planned, [
    { stage: 'a', entry: 'keep', policy: 'delete', files: [file] },
  ]);
  assert.deepEqual(afterRun, beforeRun);
  assert.deepEqual(await written(root.path), [path, 'out/x.txt']);
});

void test.each([{ bytes: 'x' }, { bytes: 'mine' }], ({ bytes }) =>
  test(`a held file with the bytes "${bytes}" is still listed after another stage took its path and the first entry went`, async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    const contents = { 'out/x.txt': 'x' };
    await run(root.path, [writer(root.path, 'a', 'delete', contents)]);
    const path = await heldByKilledPrune(root.path);
    await writeFile(join(root.path, path), bytes);
    const declared = [writer(root.path, 'b', 'delete', contents)];
    await run(root.path, declared);
    await prune(root.path, declared);

    // Act
    const planned = await steps(root.path, declared);
    const events = await prune(root.path, declared);

    // Assert
    const file = { action: 'leave', path, why: 'used', by: 'b' };
    assert.deepEqual(planned, [
      { stage: 'b', entry: 'keep', policy: 'delete', files: [file] },
    ]);
    assert.deepEqual(events, [{ type: 'file', stage: 'b', file }]);
    assert.equal(await text(root.path, path), bytes);
    assert.equal(await text(root.path, 'out/x.txt'), 'x');
  }),
);

test('a recorded link to a file that a killed prune held goes with that file', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    {
      ...writer(root.path, 'a', 'delete', {}, { outputs: ['a.txt', 'latest'] }),
      run: async () => {
        await save(root.path, { 'a.txt': 'x' });
        await symlink('a.txt', join(root.path, 'latest'));
      },
    },
  ]);
  const path = await heldByKilledPrune(root.path);

  // Act
  const planned = await steps(root.path, []);
  const events = await prune(root.path, []);

  // Assert
  const deletions = [
    { action: 'delete', path },
    { action: 'delete', path: 'latest' },
  ];
  assert.deepEqual(planned, [
    { stage: 'a', entry: 'forget', policy: 'delete', files: deletions },
  ]);
  assert.deepEqual(events, [
    ...deletions.map((file) => ({ type: 'file', stage: 'a', file })),
    { type: 'forget', stage: 'a' },
  ]);
  assert.ok(!(await readdir(root.path)).includes('latest'));
});

test('a file that a declared stage still records stays while a dropped output of that stage is pruned, also when a link has the place of its folder', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const kept = { 'out/sub/x.txt': 'x' };
  await run(root.path, [
    writer(
      root.path,
      'a',
      'delete',
      { ...kept, 'y.txt': 'y' },
      { outputs: ['out', 'y.txt'] },
    ),
  ]);
  await rename(join(root.path, 'out', 'sub'), join(root.path, 'moved'));
  await symlink(join('..', 'moved'), join(root.path, 'out', 'sub'));
  await run(root.path, [
    writer(root.path, 'b', 'delete', { 'moved/x.txt': 'x' }),
  ]);

  // Act
  const events = await prune(root.path, [
    writer(root.path, 'a', 'delete', kept, { outputs: ['out'] }),
  ]);

  // Assert
  assert.deepEqual(events, [
    { type: 'file', stage: 'a', file: { action: 'delete', path: 'y.txt' } },
    {
      type: 'file',
      stage: 'b',
      file: { action: 'leave', path: 'moved/x.txt', why: 'used', by: 'a' },
    },
  ]);
  // One file under two names: the listing goes through the link `out/sub`.
  assert.deepEqual(await written(root.path), ['moved/x.txt', 'out/sub/x.txt']);
});

test('a file that a declared stage still records and that is a loop of links by now ends a prune of a dropped output of that stage before it deletes anything', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(
      root.path,
      'a',
      'delete',
      { ...recorded, 'y.txt': 'y' },
      { outputs: ['out', 'y.txt'] },
    ),
  ]);
  const before = await text(root.path, lockName);
  await rm(join(root.path, 'out/x.txt'));
  await symlink('x.txt', join(root.path, 'out/x.txt'));
  const fewer = [
    writer(root.path, 'a', 'delete', recorded, { outputs: ['out'] }),
  ];

  // Act, Assert
  await assert.rejects(steps(root.path, fewer), { code: 'ELOOP' });
  await assert.rejects(prune(root.path, fewer), { code: 'ELOOP' });
  assert.equal(await text(root.path, 'y.txt'), 'y');
  assert.equal(await text(root.path, lockName), before);
});

test(
  'a run in a folder that refuses its listing records the stage, so the next run skips it, and a prune ends with that error and deletes nothing',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'chmod does not refuse a listing on Windows or for root'
        : false,
  },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [
      writer(root.path, 'a', 'delete', { 'out/x.txt': 'x', 'out/y.txt': 'y' }),
    ]);
    const before = (await saved(root.path))['a']?.outputs;
    const former = { 'out/x.txt': before?.['out/x.txt'] };
    await rm(join(root.path, 'out', 'x.txt'));
    const declared = [writer(root.path, 'a', 'delete', { 'out/y.txt': 'new' })];
    await chmod(join(root.path, 'out'), 0o311);
    try {
      // Act
      const first = await run(root.path, declared);
      const second = await run(root.path, declared);

      // Assert
      assert.equal(first.at(-1)?.type, 'done');
      assert.deepEqual(second, [{ type: 'skip', stage: 'a' }]);
      assert.deepEqual((await saved(root.path))['a']?.formerOutputs, former);
      await assert.rejects(steps(root.path, []), { code: 'EACCES' });
      await assert.rejects(prune(root.path, []), { code: 'EACCES' });
      assert.equal(await text(root.path, 'out/y.txt'), 'new');
    } finally {
      await chmod(join(root.path, 'out'), 0o755);
    }
  },
);

test('a retained file or a former output whose path is a folder now, or is under a file now, counts as absent', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'paid', 'retain', { x: 'x', 'y/1.txt': '1' }),
    writer(root.path, 'score', 'delete', { a: 'a', b: 'b', 'c/1.txt': '1' }),
  ]);
  for (const path of ['x', 'y', 'b', 'c'])
    await rm(join(root.path, path), { recursive: true });
  await save(root.path, {
    'x/mine.txt': 'mine',
    y: 'mine',
    'b/mine.txt': 'mine',
    c: 'mine',
  });

  // Act
  await run(root.path, [writer(root.path, 'score', 'delete', { a: 'a' })]);
  const { score } = await saved(root.path);
  const planned = await steps(root.path, [], { targets: ['paid'] });

  // Assert
  assert.deepEqual(score?.formerOutputs, {});
  assert.deepEqual(planned, [
    { stage: 'paid', entry: 'forget', policy: 'retain', retained: [] },
  ]);
});

const linksToNoFile = [
  { link: 'leads to nothing', leadsTo: 'a.txt' },
  { link: 'is in a loop of links', leadsTo: 'latest' },
  { link: 'goes through a file', leadsTo: 'code.ts/x' },
  { link: 'has a name too long for the disk', leadsTo: 'n'.repeat(300) },
  { link: 'leads to a folder', leadsTo: '.' },
];

// Runs a stage, and then makes its output `latest` a link and deletes `a.txt`.
async function runThenLink(
  root: string,
  removalPolicy: RemovalPolicy,
  leadsTo: string,
): Promise<void> {
  const contents = { 'a.txt': 'a', 'b.txt': 'b', latest: 'l' };
  await run(root, [writer(root, 's', removalPolicy, contents)]);
  await rm(join(root, 'a.txt'));
  await rm(join(root, 'latest'));
  await symlink(leadsTo, join(root, 'latest'));
}

void test.each(linksToNoFile, ({ link, leadsTo }) =>
  test(`a retained link that ${link} keeps the entry, also as a target, until a person deletes it`, async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await runThenLink(root.path, 'retain', leadsTo);
    await rm(join(root.path, 'b.txt'));
    const before = await saved(root.path);
    const selection: PruneSelection = { targets: ['s'] };

    // Act
    const planned = await steps(root.path, [], selection);
    const events = await prune(root.path, [], selection);
    const after = await saved(root.path);
    await rm(join(root.path, 'latest'));
    const last = await prune(root.path, [], selection);

    // Assert
    assert.deepEqual(planned, [
      { stage: 's', entry: 'keep', policy: 'retain', retained: ['latest'] },
    ]);
    assert.deepEqual(events, [{ type: 'retain', stage: 's' }]);
    assert.deepEqual(after, before);
    assert.deepEqual(last, [{ type: 'forget', stage: 's' }]);
  }),
);

void test.each(linksToNoFile, ({ link, leadsTo }) =>
  test(`a dropped output that is a link and ${link} is a former output, and a prune leaves it as modified with its record`, async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await runThenLink(root.path, 'delete', leadsTo);
    const recordedAs = (await saved(root.path))['s']?.outputs['latest'];
    const fewer = [writer(root.path, 's', 'delete', { 'b.txt': 'new' })];

    // Act
    const ran = await run(root.path, fewer);
    const former = (await saved(root.path))['s']?.formerOutputs;
    const events = await prune(root.path, fewer);
    const left = (await saved(root.path))['s']?.formerOutputs;

    // Assert
    const file = { action: 'leave', path: 'latest', why: 'modified' };
    assert.equal(ran.at(-1)?.type, 'done');
    assert.deepEqual(former, { latest: recordedAs });
    assert.deepEqual(events, [{ type: 'file', stage: 's', file }]);
    assert.deepEqual(left, former);
    assert.equal(await readlink(join(root.path, 'latest')), leadsTo);
  }),
);

test('a recorded file that is a loop of links by now stays as modified, and each file before and after it is deleted', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', {
      'out/1.txt': '1',
      'out/2.txt': '2',
      'out/3.txt': '3',
    }),
  ]);
  await rm(join(root.path, 'out/2.txt'));
  await symlink('there', join(root.path, 'out/2.txt'));
  await symlink('2.txt', join(root.path, 'out/there'));

  // Act
  const planned = await steps(root.path, []);
  const events = await prune(root.path, []);
  const second = await prune(root.path, []);

  // Assert
  const loop = { action: 'leave', path: 'out/2.txt', why: 'modified' };
  const decided = [
    { action: 'delete', path: 'out/1.txt' },
    loop,
    { action: 'delete', path: 'out/3.txt' },
  ];
  assert.deepEqual(planned, [
    { stage: 'a', entry: 'keep', policy: 'delete', files: decided },
  ]);
  assert.deepEqual(
    events,
    decided.map((file) => ({ type: 'file', stage: 'a', file })),
  );
  assert.deepEqual(second, [{ type: 'file', stage: 'a', file: loop }]);
  assert.equal(await readlink(join(root.path, 'out/2.txt')), 'there');
  assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
});

test('a recorded loop of links inside the output folder of a declared stage is used by it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
  await rm(join(root.path, 'out/x.txt'));
  await symlink('x.txt', join(root.path, 'out/x.txt'));

  // Act
  const planned = await over(root.path, [
    writer(root.path, 'b', 'delete', {}, { outputs: ['out'] }),
  ]).planPrune();

  // Assert
  assert.equal(planned.toString(), 'a: leave "out/x.txt": used by "b"');
});

test('a recorded link to a folder inside the output folder of a declared stage is used by it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
  await save(root.path, { 'v2/f.txt': 'f' });
  await rm(join(root.path, 'out/x.txt'));
  await symlink('../v2', join(root.path, 'out/x.txt'));

  // Act
  const planned = await over(root.path, [
    writer(root.path, 'b', 'delete', {}, { outputs: ['out'] }),
  ]).planPrune();

  // Assert
  assert.equal(planned.toString(), 'a: leave "out/x.txt": used by "b"');
});

test('a held file that is a loop of links by now stays as modified, and so does a recorded link to its old name', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
  const held = await heldByKilledPrune(root.path);
  await run(root.path, [
    {
      ...writer(root.path, 'b', 'delete', {}, { outputs: ['z'] }),
      run: async () => {
        await save(root.path, recorded);
        await symlink('out/x.txt', join(root.path, 'z'));
      },
    },
  ]);
  await rm(join(root.path, 'out/x.txt'));
  await rm(join(root.path, held));
  await symlink(basename(held), join(root.path, held));

  // Act
  const planned = await over(root.path, []).planPrune();
  const events = await prune(root.path, []);

  // Assert
  assert.equal(
    planned.toString(),
    [`a: leave "${held}": modified`, 'b: leave "z": modified'].join('\n'),
  );
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path: held, why: 'modified' },
    },
    {
      type: 'file',
      stage: 'b',
      file: { action: 'leave', path: 'z', why: 'modified' },
    },
  ]);
  assert.deepEqual(Object.keys(await saved(root.path)), ['a', 'b']);
});

test('a run whose dropped output is in a folder that is a loop of links by now is recorded, and a prune ends with ELOOP and deletes nothing', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 's', 'delete', { ...recorded, a: 'a', b: 'b' }),
  ]);
  const outputs = (await saved(root.path))['s']?.outputs;
  await rm(join(root.path, 'out'), { recursive: true });
  await symlink('out', join(root.path, 'out'));
  const fewer = [writer(root.path, 's', 'delete', { b: 'new' })];

  // Act
  const first = await run(root.path, fewer);
  const second = await run(root.path, fewer);

  // Assert
  assert.equal(first.at(-1)?.type, 'done');
  assert.deepEqual(second, [{ type: 'skip', stage: 's' }]);
  assert.deepEqual((await saved(root.path))['s']?.formerOutputs, {
    a: outputs?.['a'],
    'out/x.txt': outputs?.['out/x.txt'],
  });
  await assert.rejects(steps(root.path, fewer), { code: 'ELOOP' });
  await assert.rejects(prune(root.path, fewer), { code: 'ELOOP' });
  assert.equal(await text(root.path, 'a'), 'a');
});

test(
  'a run whose dropped output is in a folder that it may not enter is recorded, with that output as a former one',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'chmod does not close a folder on Windows or for root'
        : false,
  },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [
      writer(root.path, 's', 'delete', { ...recorded, b: 'b' }),
    ]);
    const outputs = (await saved(root.path))['s']?.outputs;
    await chmod(join(root.path, 'out'), 0o000);
    try {
      // Act
      const events = await run(root.path, [
        writer(root.path, 's', 'delete', { b: 'new' }),
      ]);

      // Assert
      assert.equal(events.at(-1)?.type, 'done');
      assert.deepEqual((await saved(root.path))['s']?.formerOutputs, {
        'out/x.txt': outputs?.['out/x.txt'],
      });
    } finally {
      await chmod(join(root.path, 'out'), 0o755);
    }
  },
);

void test.each(linksToNoFile, ({ link, leadsTo }) =>
  test(`a recorded link that ${link} stays as modified, and each file before and after it is deleted`, async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    const contents = { b: 'b', latest: 'l', z: 'z' };
    await run(root.path, [writer(root.path, 'a', 'delete', contents)]);
    await rm(join(root.path, 'latest'));
    await symlink(leadsTo, join(root.path, 'latest'));

    // Act
    const planned = await over(root.path, []).planPrune();
    const events = await prune(root.path, []);
    const second = await prune(root.path, []);

    // Assert
    const left = {
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path: 'latest', why: 'modified' },
    };
    assert.equal(
      planned.toString(),
      ['a: delete "b"', 'a: leave "latest": modified', 'a: delete "z"'].join(
        '\n',
      ),
    );
    assert.deepEqual(events, [
      { type: 'file', stage: 'a', file: { action: 'delete', path: 'b' } },
      left,
      { type: 'file', stage: 'a', file: { action: 'delete', path: 'z' } },
    ]);
    assert.deepEqual(second, [left]);
    assert.equal(await readlink(join(root.path, 'latest')), leadsTo);
    assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
  }),
);

const closedFolder = {
  skip:
    process.platform === 'win32' || process.getuid?.() === 0
      ? 'chmod does not close a folder or a file on Windows or for root'
      : false,
};

void test.each(
  [
    { policy: 'delete', plan: ['delete "b"', 'leave "latest": modified'] },
    { policy: 'retain', plan: ['retain "b"', 'retain "latest"'] },
  ] as const,
  ({ policy, plan }) =>
    test(
      `a recorded link of a ${policy} stage into a folder that the process may not enter stays with its record, and is a former output when the stage drops it`,
      closedFolder,
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory('prune-', {
          files,
        });
        const contents = { b: 'b', latest: 'l' };
        await run(root.path, [writer(root.path, 's', policy, contents)]);
        const shut = join(root.path, 'shut');
        await mkdir(shut);
        await rm(join(root.path, 'latest'));
        await symlink('shut/x', join(root.path, 'latest'));
        const selection: PruneSelection = { targets: ['s'] };
        await chmod(shut, 0o000);
        try {
          // Act
          const planned = await over(root.path, []).planPrune(selection);
          await prune(root.path, [], selection);
          const entries = Object.keys(await saved(root.path));
          await run(root.path, [writer(root.path, 's', policy, { c: 'c' })]);
          const former = (await saved(root.path))['s']?.formerOutputs;

          // Assert
          assert.equal(
            planned.toString(),
            plan.map((line) => `s: ${line}`).join('\n'),
          );
          assert.deepEqual(entries, ['s']);
          assert.equal(typeof former?.['latest'], 'string');
          assert.equal(await readlink(join(root.path, 'latest')), 'shut/x');
        } finally {
          await chmod(shut, 0o755);
        }
      },
    ),
);

void test.each(
  [
    {
      policy: 'delete',
      plan: ['delete "a.txt"', 'leave "out/x.txt": modified'],
    },
    { policy: 'retain', plan: ['retain "a.txt"', 'retain "out/x.txt"'] },
  ] as const,
  ({ policy, plan }) =>
    test(
      `a recorded file of a ${policy} stage in a folder that lists its names and lets no process enter stays with its record`,
      closedFolder,
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory('prune-', {
          files,
        });
        const contents = { 'a.txt': 'a', ...recorded };
        await run(root.path, [writer(root.path, 's', policy, contents)]);
        const selection: PruneSelection = { targets: ['s'] };
        await chmod(join(root.path, 'out'), 0o444);
        try {
          // Act
          const planned = await over(root.path, []).planPrune(selection);
          await prune(root.path, [], selection);

          // Assert
          assert.equal(
            planned.toString(),
            plan.map((line) => `s: ${line}`).join('\n'),
          );
          assert.deepEqual(Object.keys(await saved(root.path)), ['s']);
        } finally {
          await chmod(join(root.path, 'out'), 0o755);
        }
        assert.equal(await text(root.path, 'out/x.txt'), 'x');
      },
    ),
);

test('a held link that has a name too long for the disk by now stays as modified, and each other file is deleted', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { ...recorded, z: 'z' }),
  ]);
  const held = await heldByKilledPrune(root.path);
  await rm(join(root.path, held));
  await symlink('n'.repeat(300), join(root.path, held));

  // Act
  const planned = await over(root.path, []).planPrune();
  await prune(root.path, []);

  // Assert
  assert.equal(
    planned.toString(),
    [`a: leave "${held}": modified`, 'a: delete "z"'].join('\n'),
  );
  assert.deepEqual(await heldFiles(root.path), [held]);
  assert.deepEqual(await written(root.path), []);
  assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
});

test(
  'a recorded link to a file outside the root whose real path is longer than the system allows stays',
  {
    skip:
      process.platform === 'linux'
        ? false
        : 'the length limit of a path differs on another system',
  },
  async () => {
    // Arrange: each folder has a short link to the one in it, so a path that the
    // system takes leads to a file whose real path has more than 4096 bytes.
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await using outside = await new TemporaryFiles().directory('outside-');
    await run(root.path, [
      writer(root.path, 'a', 'delete', { b: 'b', latest: 'l' }),
    ]);
    const name = 'd'.repeat(200);
    const depth = 24;
    const folderAt = (level: number) =>
      join(outside.path, ...Array.from({ length: level }, () => 's'));
    try {
      for (let level = 0; level < depth; level++) {
        await mkdir(join(folderAt(level), name));
        await symlink(name, join(folderAt(level), 's'));
      }
      const file = join(folderAt(depth), 'x');
      await writeFile(file, 'l');
      await rm(join(root.path, 'latest'));
      await symlink(file, join(root.path, 'latest'));

      // Act
      const planned = await over(root.path, []).planPrune();
      await prune(root.path, []);

      // Assert
      assert.equal(
        planned.toString(),
        ['a: delete "b"', 'a: leave "latest": modified'].join('\n'),
      );
      assert.equal(await text(root.path, 'latest'), 'l');
      assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
    } finally {
      // From the deepest folder up: no call can take the whole real path.
      for (let level = depth - 1; level >= 0; level--)
        await rm(join(folderAt(level), name), { recursive: true, force: true });
    }
  },
);

test(
  'a recorded file that may not be read ends a prune before it deletes anything, also when it is in a later stage',
  closedFolder,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [
      writer(root.path, 'a', 'delete', { 'a.txt': 'a' }),
      writer(root.path, 'b', 'delete', { 'b/1.txt': '1', 'b/2.txt': '2' }),
    ]);
    const before = await text(root.path, lockName);
    await chmod(join(root.path, 'b/2.txt'), 0o000);

    // Act
    const pruned = prune(root.path, []);

    // Assert
    await assert.rejects(pruned, { code: 'EACCES', syscall: 'open' });
    assert.deepEqual(await written(root.path), ['a.txt', 'b/1.txt', 'b/2.txt']);
    assert.equal(await text(root.path, lockName), before);
  },
);

test(
  'a signal that is aborted before the start ends a prune before it reads the first file, also one that may not be read',
  closedFolder,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [writer(root.path, 'a', 'delete', { 'a.txt': 'a' })]);
    const before = await text(root.path, lockName);
    const signal = AbortSignal.abort();
    await chmod(join(root.path, 'a.txt'), 0o000);
    try {
      // Act
      const aborted = Array.fromAsync(over(root.path, []).prune({ signal }));

      // Assert
      await assert.rejects(aborted, (error) => error === signal.reason);
      assert.deepEqual(await written(root.path), ['a.txt']);
      assert.equal(await text(root.path, lockName), before);
    } finally {
      await chmod(join(root.path, 'a.txt'), 0o644);
    }
  },
);

test(
  'a signal that aborts while a prune decides its files ends it at the next file, before one that may not be read',
  closedFolder,
  async (t) => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [
      writer(root.path, 'a', 'delete', { '1.txt': '1', '2.txt': '2' }),
    ]);
    await chmod(join(root.path, '2.txt'), 0o000);
    const controller = new AbortController();
    const { signal } = controller;

    // Act: it aborts while the prune is at the first file.
    const abort = nextRead(join(root.path, '1.txt'), t.signal).then(() => {
      controller.abort();
    });
    const aborted = Array.fromAsync(over(root.path, []).prune({ signal }));

    // Assert
    await Promise.all([
      abort,
      assert.rejects(aborted, (error) => error === signal.reason),
    ]);
    assert.deepEqual(await written(root.path), ['1.txt', '2.txt']);
  },
);

test('a plan that is asked with an object that also holds an aborted signal lists every file, as a plan without it does', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { '1.txt': '1', '2.txt': '2' }),
  ]);
  const selection: PruneSelection = { targets: ['a'] };
  const withSignal = { ...selection, signal: AbortSignal.abort() };

  // Act
  const plan = await over(root.path, []).planPrune(withSignal);
  const planWithout = await over(root.path, []).planPrune(selection);

  // Assert
  const expected: readonly PruneStep[] = [
    {
      stage: 'a',
      entry: 'forget',
      policy: 'delete',
      files: [
        { action: 'delete', path: '1.txt' },
        { action: 'delete', path: '2.txt' },
      ],
    },
  ];
  assert.deepEqual(plan.steps, expected);
  assert.deepEqual(planWithout.steps, expected);
});

// Prunes every stage in a process where a folder has no inode number: no such
// disk is at hand, so the process replaces its own stat and lstat. Gives the
// name of the error, or the path of each file with what happened to it.
async function pruneWithNoInodeAt(
  root: string,
  folder: string,
): Promise<string[]> {
  const { stdout } = await new NodeCommand(
    `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    for (const name of ['stat', 'lstat']) {
      const read = fs.promises[name];
      fs.promises[name] = async (path, options) => {
        const stats = await read(path, options);
        if (typeof stats?.ino === 'bigint' && Buffer.from(path).toString().endsWith(${JSON.stringify(`/${folder}`)}))
          stats.ino = 0n;
        return stats;
      };
    }
    syncBuiltinESMExports();
    const { Pipeline } = await import(${JSON.stringify(new URL('./index.ts', import.meta.url).href)});
    const pipeline = new Pipeline({
      root: ${JSON.stringify(root)},
      lock: ${JSON.stringify(lockName)},
      stages: [],
    });
    try {
      for await (const { type, file } of pipeline.prune())
        if (type === 'file') console.log(file.path, file.why ?? file.action);
    } catch ({ name }) {
      console.log(name);
    }
  `,
    { name: 'prune with no inode', env: process.env, clock: globalThis },
  ).run();
  return stdout.trim().split('\n');
}

test('a disk with no inode numbers that holds only a later recorded file ends a prune before it deletes anything', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'a', 'delete', { 'a.txt': 'a', ...recorded }),
  ]);

  // Act
  const reported = await pruneWithNoInodeAt(root.path, 'out');

  // Assert
  assert.deepEqual(reported, ['FileIdentityError']);
  assert.deepEqual(await written(root.path), ['a.txt', 'out/x.txt']);
  assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
});

test('a recorded link whose way to its deleted target crosses a disk with no inode numbers stays as modified, and ends no prune', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    {
      ...writer(root.path, 'a', 'delete', {}, { outputs: ['a.txt', 'latest'] }),
      run: async () => {
        await save(root.path, { 'a.txt': 'a' });
        await mkdir(join(root.path, 'odd'));
        await symlink('../a.txt', join(root.path, 'odd/middle'));
        await symlink('odd/middle', join(root.path, 'latest'));
      },
    },
  ]);

  // Act
  const reported = await pruneWithNoInodeAt(root.path, 'odd');

  // Assert
  assert.deepEqual(reported, ['a.txt delete', 'latest modified']);
  assert.equal(await readlink(join(root.path, 'latest')), 'odd/middle');
  assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
});

test(
  'a recorded link whose way to its deleted target crosses a folder with no inode number and a name that is not UTF-8 stays as modified, and ends no prune',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    const middle = Buffer.concat([latin1, Buffer.from('/middle')]);
    await run(root.path, [
      {
        ...writer(
          root.path,
          'a',
          'delete',
          {},
          { outputs: ['a.txt', 'latest'] },
        ),
        run: async () => {
          await save(root.path, { 'a.txt': 'a' });
          await mkdir(latin1In(root.path));
          await symlink(
            '../a.txt',
            Buffer.concat([latin1In(root.path), Buffer.from('/middle')]),
          );
          await symlink(middle, join(root.path, 'latest'));
        },
      },
    ]);

    // Act
    const reported = await pruneWithNoInodeAt(root.path, latin1.toString());

    // Assert
    assert.deepEqual(reported, ['a.txt delete', 'latest modified']);
    assert.deepEqual(
      await readlink(join(root.path, 'latest'), { encoding: 'buffer' }),
      middle,
    );
    assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
  },
);

test(
  'a use whose way crosses a folder with no inode number and a name that is not UTF-8 ends a prune before it deletes anything',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    const middle = Buffer.from('/middle');
    await run(root.path, [
      writer(root.path, 'a', 'delete', { 'a.txt': 'a' }),
      {
        ...writer(root.path, 'b', 'retain', {}, { outputs: ['in'] }),
        run: async () => {
          await mkdir(latin1In(root.path));
          await symlink(
            '../a.txt',
            Buffer.concat([latin1In(root.path), middle]),
          );
          await symlink(Buffer.concat([latin1, middle]), join(root.path, 'in'));
        },
      },
    ]);

    // Act
    const reported = await pruneWithNoInodeAt(root.path, latin1.toString());

    // Assert
    assert.deepEqual(reported, ['DiskNameError']);
    assert.equal(await text(root.path, 'a.txt'), 'a');
    assert.deepEqual(Object.keys(await saved(root.path)), ['a', 'b']);
  },
);

void test.each(
  [
    { policy: 'delete', word: 'leave', why: ': modified' },
    { policy: 'retain', word: 'retain', why: '' },
  ] as const,
  ({ policy, word, why }) =>
    test(`a folder at the held name of a file of a ${policy} stage keeps the entry, also as a target, until a person deletes it`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [writer(root.path, 's', 'delete', recorded)]);
      const held = await heldByKilledPrune(root.path);
      await rm(join(root.path, held));
      await mkdir(join(root.path, held));
      // A run of the declared stage puts the policy in the entry.
      await run(root.path, [writer(root.path, 's', policy, recorded)]);
      await rm(join(root.path, 'out/x.txt'));
      const selection: PruneSelection = { targets: ['s'] };

      // Act
      const planned = await over(root.path, []).planPrune(selection);
      await prune(root.path, [], selection);
      const entries = Object.keys(await saved(root.path));
      await rm(join(root.path, held), { recursive: true });
      const last = await prune(root.path, [], selection);

      // Assert
      assert.equal(planned.toString(), `s: ${word} "${held}"${why}`);
      assert.deepEqual(entries, ['s']);
      assert.deepEqual(last, [{ type: 'forget', stage: 's' }]);
    }),
);

void test.each(
  [{ policy: 'delete' }, { policy: 'retain' }] as const,
  ({ policy }) =>
    test(
      `a folder at the recorded path of a ${policy} stage counts as absent, also in a folder whose name is not UTF-8`,
      anyBytes,
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory('prune-', {
          files,
        });
        await mkdir(latin1In(root.path));
        await symlink(latin1, join(root.path, 'out'));
        await run(root.path, [writer(root.path, 's', policy, recorded)]);
        await rm(join(root.path, 'out/x.txt'));
        await mkdir(join(root.path, 'out/x.txt'));

        // Act
        const events = await prune(root.path, [], { targets: ['s'] });

        // Assert
        assert.deepEqual(events, [{ type: 'forget', stage: 's' }]);
        assert.ok((await stat(join(root.path, 'out/x.txt'))).isDirectory());
      },
    ),
);

void test.each(
  [
    {
      policy: 'delete',
      line: 's: leave "z": modified',
      event: {
        type: 'file',
        stage: 's',
        file: { action: 'leave', path: 'z', why: 'modified' },
      },
    },
    {
      policy: 'retain',
      line: 's: retain "z"',
      event: { type: 'retain', stage: 's' },
    },
  ] as const,
  ({ policy, line, event }) =>
    test(`a recorded link of a ${policy} stage stays with its record when a folder replaces the recorded file that it leads to`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      const target = join(root.path, 't');
      await run(root.path, [
        {
          ...writer(root.path, 's', policy, {}, { outputs: ['t', 'z'] }),
          run: async () => {
            await save(root.path, { t: 't' });
            await symlink('t', join(root.path, 'z'));
          },
        },
      ]);
      await rm(target);
      await mkdir(target);
      const before = await saved(root.path);
      const selection: PruneSelection = { targets: ['s'] };

      // Act
      const planned = await over(root.path, []).planPrune(selection);
      const events = await prune(root.path, [], selection);

      // Assert
      assert.equal(planned.toString(), line);
      assert.deepEqual(events, [event]);
      assert.deepEqual(await saved(root.path), before);
      assert.equal(await readlink(join(root.path, 'z')), 't');
      assert.ok((await stat(target)).isDirectory());
    }),
);

void test.each(
  [
    {
      policy: 'delete',
      line: 's: leave "z": used by "d"',
      event: {
        type: 'file',
        stage: 's',
        file: { action: 'leave', path: 'z', why: 'used', by: 'd' },
      },
    },
    {
      policy: 'retain',
      line: 's: retain "z"',
      event: { type: 'retain', stage: 's' },
    },
  ] as const,
  ({ policy, line, event }) =>
    test(`a recorded file of a ${policy} stage that a declared stage makes a link to a folder is never modified, and stays with its record`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [writer(root.path, 's', policy, { z: 'z' })]);
      const declared = [
        {
          ...writer(root.path, 'd', 'retain', {}, { outputs: ['z'] }),
          run: async () => {
            await save(root.path, { 'v2/f': 'f' });
            await rm(join(root.path, 'z'));
            await symlink('v2', join(root.path, 'z'));
          },
        },
      ];
      await run(root.path, declared);
      const before = await saved(root.path);
      const selection: PruneSelection = { targets: ['s'] };

      // Act
      const planned = await over(root.path, declared).planPrune(selection);
      const events = await prune(root.path, declared, selection);

      // Assert
      assert.equal(planned.toString(), line);
      assert.deepEqual(events, [event]);
      assert.deepEqual(await saved(root.path), before);
      assert.equal(await readlink(join(root.path, 'z')), 'v2');
      assert.equal(await text(root.path, 'v2/f'), 'f');
    }),
);

void test.each(
  [
    {
      way: 'a link with a relative text',
      file: 'a.txt',
      reads: 'o/a',
      arrange: (root: string) => symlink('../a.txt', join(root, 'o/a')),
    },
    {
      way: 'a link with an absolute text',
      file: 'a.txt',
      reads: 'o/a',
      arrange: (root: string) =>
        symlink(join(root, 'a.txt'), join(root, 'o/a')),
    },
    {
      way: 'a link two folders below',
      file: 'a.txt',
      reads: 'o/x/y/a',
      arrange: async (root: string) => {
        await mkdir(join(root, 'o/x/y'), { recursive: true });
        await symlink('../../../a.txt', join(root, 'o/x/y/a'));
      },
    },
    {
      way: 'a link to its folder',
      file: 'lib/a.txt',
      reads: 'o/lib/a.txt',
      arrange: (root: string) => symlink('../lib', join(root, 'o/lib')),
    },
    {
      way: 'a link in a folder of the root that a link leads to',
      file: 'a.txt',
      reads: 'o/lib/a',
      arrange: async (root: string) => {
        await mkdir(join(root, 'lib'));
        await symlink('../a.txt', join(root, 'lib/a'));
        await symlink('../lib', join(root, 'o/lib'));
      },
    },
    {
      way: 'a link in a folder outside the root that a link leads to',
      file: 'a.txt',
      reads: 'o/far/a',
      arrange: async (root: string, outside: string) => {
        await symlink(join(root, 'a.txt'), join(outside, 'a'));
        await symlink(outside, join(root, 'o/far'));
      },
    },
  ],
  ({ way, file, reads, arrange }) =>
    test(`a recorded file that the output folder of a declared stage reaches through ${way} is used before the stage has run, and another file goes`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await using outside = await new TemporaryFiles().directory('outside-');
      await run(root.path, [
        writer(root.path, 's', 'delete', { [file]: 'a', 'z.txt': 'z' }),
      ]);
      await mkdir(join(root.path, 'o'));
      await arrange(root.path, outside.path);
      const declared = [
        writer(root.path, 'd', 'retain', {}, { outputs: ['o'] }),
      ];

      // Act
      const planned = await steps(root.path, declared);
      const events = await prune(root.path, declared);

      // Assert
      const fates = [
        { action: 'leave', path: file, why: 'used', by: 'd' },
        { action: 'delete', path: 'z.txt' },
      ];
      assert.deepEqual(planned, [
        { stage: 's', entry: 'keep', policy: 'delete', files: fates },
      ]);
      assert.deepEqual(
        events,
        fates.map((fate) => ({ type: 'file', stage: 's', file: fate })),
      );
      assert.equal(await text(root.path, reads), 'a');
      await assert.rejects(text(root.path, 'z.txt'), { code: 'ENOENT' });
    }),
);

test('a recorded file that a declared stage links to from its output folder stays, so the stage is up to date with an output that reads', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 's', 'delete', { 'a.txt': 'a' })]);
  const declared = [
    {
      ...writer(root.path, 'd', 'retain', {}, { outputs: ['o'] }),
      run: async () => {
        await mkdir(join(root.path, 'o'));
        await symlink('../a.txt', join(root.path, 'o/a'));
      },
    },
  ];
  await run(root.path, declared);

  // Act
  const events = await prune(root.path, declared);
  const next = await run(root.path, declared);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 's',
      file: { action: 'leave', path: 'a.txt', why: 'used', by: 'd' },
    },
  ]);
  assert.deepEqual(next, [{ type: 'skip', stage: 'd' }]);
  assert.equal(await text(root.path, 'o/a'), 'a');
});

test(
  'a link in a folder whose name is not UTF-8, in the output folder of a declared stage, uses the file that it leads to',
  anyBytes,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [
      writer(root.path, 's', 'delete', { 'a.txt': 'a', 'z.txt': 'z' }),
    ]);
    const folder = latin1In(join(root.path, 'o'));
    await mkdir(folder, { recursive: true });
    await symlink('../../a.txt', Buffer.concat([folder, Buffer.from('/a')]));

    // Act
    const events = await prune(root.path, [
      writer(root.path, 'd', 'retain', {}, { outputs: ['o'] }),
    ]);

    // Assert
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 's',
        file: { action: 'leave', path: 'a.txt', why: 'used', by: 'd' },
      },
      { type: 'file', stage: 's', file: { action: 'delete', path: 'z.txt' } },
    ]);
    assert.equal(await text(root.path, 'a.txt'), 'a');
  },
);

void test.each(
  [
    {
      use: 'the output of a declared stage goes through',
      links: { z: 'v2' },
      declares: { outputs: ['z/f'] },
    },
    {
      use: 'the input path of a declared stage goes through',
      links: { z: 'v2' },
      declares: { inputs: ['z/f'] },
    },
    {
      use: 'an output that is not there yet goes through',
      links: { z: 'v2' },
      declares: { outputs: ['z/sub/f'] },
    },
    {
      use: 'an output goes through after another link, whose text ends in "/"',
      links: { y: 'v2', z: 'y/' },
      declares: { outputs: ['z/f'] },
    },
    {
      use: 'a link in the output folder of a declared stage goes through',
      links: { y: 'v2', 'o/a': '../y/f' },
      declares: { outputs: ['o'] },
    },
  ],
  ({ use, links, declares }) =>
    test(`a recorded link to a folder that ${use} is used`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      const recordedLinks = Object.keys(links).filter(
        (path) => !path.includes('/'),
      );
      await run(root.path, [
        writer(
          root.path,
          's',
          'delete',
          Object.fromEntries(recordedLinks.map((path) => [path, 'old'])),
        ),
      ]);
      await save(root.path, { 'v2/f': 'f' });
      await mkdir(join(root.path, 'o'));
      for (const [path, leadsTo] of Object.entries(links)) {
        await rm(join(root.path, path), { force: true });
        await symlink(leadsTo, join(root.path, path));
      }
      const declared = [writer(root.path, 'd', 'retain', {}, declares)];

      // Act
      const planned = await over(root.path, declared).planPrune();
      const events = await prune(root.path, declared);

      // Assert
      assert.equal(
        planned.toString(),
        recordedLinks
          .map((path) => `s: leave "${path}": used by "d"`)
          .join('\n'),
      );
      assert.deepEqual(
        events,
        recordedLinks.map((path) => ({
          type: 'file',
          stage: 's',
          file: { action: 'leave', path, why: 'used', by: 'd' },
        })),
      );
      for (const [path, leadsTo] of Object.entries(links))
        assert.equal(await readlink(join(root.path, path)), leadsTo);
    }),
);

test('a former output that its own stage made a link to the folder of its new output is used by that stage', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'd', 'delete', { data: 'old' })]);
  const declared = [
    {
      ...writer(root.path, 'd', 'delete', {}, { outputs: ['data/a'] }),
      run: async () => {
        await rm(join(root.path, 'data'));
        await save(root.path, { 'v2/a': 'a' });
        await symlink('v2', join(root.path, 'data'));
      },
    },
  ];
  await run(root.path, declared);

  // Act
  const events = await prune(root.path, declared);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'd',
      file: { action: 'leave', path: 'data', why: 'used', by: 'd' },
    },
  ]);
  assert.equal(await text(root.path, 'data/a'), 'a');
});

test('a link that an output goes through uses no other file of the folder that it leads to, and no other link to that folder', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 's', 'delete', { 'v2/old': 'o', z: 'z', zz: 'z' }),
  ]);
  await save(root.path, { 'v2/f': 'f' });
  for (const path of ['z', 'zz']) {
    await rm(join(root.path, path));
    await symlink('v2', join(root.path, path));
  }
  const declared = [writer(root.path, 'd', 'retain', {}, { outputs: ['z/f'] })];

  // Act
  const planned = await over(root.path, declared).planPrune();
  await prune(root.path, declared);

  // Assert
  assert.equal(
    planned.toString(),
    [
      's: delete "v2/old"',
      's: leave "z": used by "d"',
      's: leave "zz": modified',
    ].join('\n'),
  );
  assert.deepEqual(await readdir(join(root.path, 'v2')), ['f']);
  assert.equal(await text(root.path, 'z/f'), 'f');
});

test('a recorded link to a file goes, also when a declared output has it in the place of a folder', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    {
      ...writer(root.path, 's', 'delete', {}, { outputs: ['a.txt', 'z'] }),
      run: async () => {
        await save(root.path, { 'a.txt': 'a' });
        await symlink('a.txt', join(root.path, 'z'));
      },
    },
  ]);

  // Act
  const events = await prune(root.path, [
    writer(root.path, 'd', 'retain', {}, { outputs: ['z/f'] }),
  ]);

  // Assert
  assert.deepEqual(events, [
    ...['a.txt', 'z'].map((path) => ({
      type: 'file',
      stage: 's',
      file: { action: 'delete', path },
    })),
    { type: 'forget', stage: 's' },
  ]);
  assert.deepEqual(await written(root.path), []);
});

void test.each(
  [
    { loop: 'a loop of links', links: { a: 'a' } },
    { loop: 'two links to the folder itself', links: { a: '.', b: '.' } },
  ],
  ({ loop, links }) =>
    test(`${loop} in the output folder of a declared stage ends no prune and keeps no other file`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [writer(root.path, 's', 'delete', recorded)]);
      await mkdir(join(root.path, 'o'));
      for (const [name, leadsTo] of Object.entries(links))
        await symlink(leadsTo, join(root.path, 'o', name));

      // Act
      const events = await prune(root.path, [
        writer(root.path, 'd', 'retain', {}, { outputs: ['o'] }),
      ]);

      // Assert
      assert.deepEqual(events, [
        {
          type: 'file',
          stage: 's',
          file: { action: 'delete', path: 'out/x.txt' },
        },
        { type: 'forget', stage: 's' },
      ]);
    }),
);

test(
  'an output folder with a link to the folder around the root uses each recorded file, and the prune lists nothing there',
  closedFolder,
  async () => {
    // Arrange: a listing of the closed folder beside the root would end the
    // prune with EACCES.
    await using around = await new TemporaryFiles().directory('around-', {
      files: { 'root/code.ts': files['code.ts'], 'shut/x': 'x' },
    });
    const root = join(around.path, 'root');
    await run(root, [writer(root, 's', 'delete', recorded)]);
    await mkdir(join(root, 'o'));
    await symlink('../..', join(root, 'o/a'));
    await chmod(join(around.path, 'shut'), 0o000);
    try {
      // Act
      const events = await prune(root, [
        writer(root, 'd', 'retain', {}, { outputs: ['o'] }),
      ]);

      // Assert
      assert.deepEqual(events, [
        {
          type: 'file',
          stage: 's',
          file: { action: 'leave', path: 'out/x.txt', why: 'used', by: 'd' },
        },
      ]);
      assert.equal(await text(root, 'out/x.txt'), 'x');
    } finally {
      await chmod(join(around.path, 'shut'), 0o755);
    }
  },
);

test(
  'a folder that may not be listed, behind a link in the output folder of a declared stage, ends a prune before it deletes anything',
  closedFolder,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [writer(root.path, 's', 'delete', recorded)]);
    const before = await text(root.path, lockName);
    const shut = join(root.path, 'shut');
    await mkdir(shut);
    await mkdir(join(root.path, 'o'));
    await symlink('../shut', join(root.path, 'o/a'));
    const declared = [writer(root.path, 'd', 'retain', {}, { outputs: ['o'] })];
    await chmod(shut, 0o000);
    try {
      // Act, Assert
      await assert.rejects(steps(root.path, declared), { code: 'EACCES' });
      await assert.rejects(prune(root.path, declared), { code: 'EACCES' });
      assert.equal(await text(root.path, 'out/x.txt'), 'x');
      assert.equal(await text(root.path, lockName), before);
    } finally {
      await chmod(shut, 0o755);
    }
  },
);

test('a held file stays as used when a link in the output folder of a declared stage leads to its recorded path, and so does what a held link leads to, also after a held link that nobody can follow', async () => {
  // Arrange: a held link to a name too long for the disk comes first, and a held
  // link to `out/y.txt` last.
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 's', 'delete', { ...recorded, 'out/y.txt': 'y' }),
  ]);
  const held = await heldByKilledPrune(root.path);
  const heldAs = (digit: string) =>
    held.replace(/\.prune-[\da-f-]{36}/, `.prune-${digit.repeat(36)}`);
  await symlink('n'.repeat(300), join(root.path, heldAs('0')));
  await symlink('y.txt', join(root.path, heldAs('f')));
  await mkdir(join(root.path, 'o'));
  await symlink('../out/x.txt', join(root.path, 'o/a'));

  // Act
  const events = await prune(root.path, [
    writer(root.path, 'd', 'retain', {}, { outputs: ['o'] }),
  ]);

  // Assert
  assert.deepEqual(
    events,
    [heldAs('0'), held, heldAs('f'), 'out/y.txt'].map((path) => ({
      type: 'file',
      stage: 's',
      file: { action: 'leave', path, why: 'used', by: 'd' },
    })),
  );
  assert.equal(await text(root.path, held), 'x');
});

test('a recorded file at the end of a chain of links from the output folder of a declared stage is used, also when the system refuses the chain', async () => {
  // Arrange: Linux refuses more than 40 links always, and from 21 links on it can
  // refuse a legal chain at random. The prune follows both in the same way.
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 's', 'delete', recorded)]);
  await mkdir(join(root.path, 'o'));
  await mkdir(join(root.path, 'chain'));
  await symlink('../chain/1', join(root.path, 'o/a'));
  for (let link = 1; link < 44; link++)
    await symlink(`${link + 1}`, join(root.path, `chain/${link}`));
  await symlink('../out/x.txt', join(root.path, 'chain/44'));

  // Act
  const events = await prune(root.path, [
    writer(root.path, 'd', 'retain', {}, { outputs: ['o'] }),
  ]);

  // Assert: not through the chain, which the system can refuse here too.
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 's',
      file: { action: 'leave', path: 'out/x.txt', why: 'used', by: 'd' },
    },
  ]);
  assert.equal(await text(root.path, 'out/x.txt'), 'x');
});

test(
  'a file that a link in a folder leads to is used by the second stage whose output leads to that folder, when the path that the prune joins is too long on the way of the first',
  {
    skip:
      process.platform === 'linux'
        ? false
        : 'the texts of the links are longer than a path can be elsewhere',
  },
  async () => {
    // Arrange: the prune joins the texts of the links, and two long ones do not
    // fit in the 4,096 bytes of a path. A reader has no such limit: with #10981
    // fixed, the first stage uses the file.
    await using root = await new TemporaryFiles().directory('prune-', {
      files: { ...files, 'shared/f': 'f' },
    });
    await run(root.path, [writer(root.path, 's', 'delete', recorded)]);
    const long = './'.repeat(1_100);
    await mkdir(join(root.path, 'a'));
    await mkdir(join(root.path, 'b'));
    await symlink(`${long}../shared`, join(root.path, 'a/in'));
    await symlink('../shared', join(root.path, 'b/in'));
    await symlink(`${long}../out/x.txt`, join(root.path, 'shared/x'));

    // Act
    const events = await prune(root.path, [
      writer(root.path, 'first', 'retain', {}, { outputs: ['a'] }),
      writer(root.path, 'second', 'retain', {}, { outputs: ['b'] }),
    ]);

    // Assert
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 's',
        file: { action: 'leave', path: 'out/x.txt', why: 'used', by: 'second' },
      },
    ]);
    assert.equal(await text(root.path, 'b/in/x'), 'x');
  },
);

test('a link in an input folder of a declared stage uses nothing', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 's', 'delete', recorded)]);
  await mkdir(join(root.path, 'in'));
  await symlink('../out/x.txt', join(root.path, 'in/a'));

  // Act
  const events = await prune(root.path, [
    writer(root.path, 'd', 'retain', { d: 'd' }, { inputs: ['in'] }),
  ]);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 's',
      file: { action: 'delete', path: 'out/x.txt' },
    },
    { type: 'forget', stage: 's' },
  ]);
});

void test.each(
  [
    {
      policy: 'delete',
      line: 's: leave "z": outside the root',
      event: {
        type: 'file',
        stage: 's',
        file: { action: 'leave', path: 'z', why: 'outside' },
      },
    },
    {
      policy: 'retain',
      line: 's: retain "z"',
      event: { type: 'retain', stage: 's' },
    },
  ] as const,
  ({ policy, line, event }) =>
    test(
      `a recorded link of a ${policy} stage that leads to a device stays with its record`,
      {
        skip: process.platform === 'win32' ? 'Windows has no /dev/null' : false,
      },
      async () => {
        // Arrange
        await using root = await new TemporaryFiles().directory('prune-', {
          files,
        });
        await run(root.path, [writer(root.path, 's', policy, { z: 'z' })]);
        await rm(join(root.path, 'z'));
        await symlink('/dev/null', join(root.path, 'z'));
        const before = await saved(root.path);
        const selection: PruneSelection = { targets: ['s'] };

        // Act
        const planned = await over(root.path, []).planPrune(selection);
        const events = await prune(root.path, [], selection);

        // Assert
        assert.equal(planned.toString(), line);
        assert.deepEqual(events, [event]);
        assert.deepEqual(await saved(root.path), before);
        assert.equal(await readlink(join(root.path, 'z')), '/dev/null');
      },
    ),
);

test('a file that a link to a loop of links replaces once it is decided stays as modified, and ends no prune', async (t) => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'kept', 'retain', retainedOutput),
    writer(root.path, 'old', 'delete', recorded),
  ]);
  const file = join(root.path, 'out/x.txt');

  // Act
  const events = await pruneThatMeets(root.path, t.signal, () => {
    rmSync(file);
    symlinkSync('loop', join(root.path, 'out/loop'));
    symlinkSync('loop', file);
  });

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'old',
      file: { action: 'leave', path: 'out/x.txt', why: 'modified' },
    },
  ]);
  assert.equal(await readlink(file), 'loop');
  assert.deepEqual(Object.keys(await saved(root.path)), ['kept', 'old']);
});

test('a delete stage that was pruned runs once more when it is declared again', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const stages = [writer(root.path, 'a', 'delete', { 'a.txt': 'a' })];
  await run(root.path, stages);
  await prune(root.path, []);

  // Act
  const events = await run(root.path, stages);

  // Assert
  assert.deepEqual(events, [
    { type: 'start', stage: 'a', reasons: [{ kind: 'never-run' }] },
    { type: 'done', stage: 'a' },
  ]);
});

test('a prune over no lock file gives no event and writes no lock', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const stages = [writer(root.path, 'a', 'delete', { 'a.txt': 'a' })];

  // Act
  const events = await prune(root.path, stages);
  const plan = await over(root.path, stages).planPrune();

  // Assert
  assert.deepEqual(events, []);
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.toString(), '');
  await assert.rejects(text(root.path, lockName), { code: 'ENOENT' });
});

test('planPrune with a lock path through a file rejects with ENOTDIR', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', {
    files: { ...files, plain: 'a file' },
  });

  // Act
  const planned = new Pipeline({
    root: root.path,
    lock: `plain/${lockName}`,
    stages: [],
  }).planPrune();

  // Assert
  await assert.rejects(planned, { code: 'ENOTDIR' });
});

void test.each(
  [
    {
      link: 'its folder, which became a link after the run',
      path: 'out/x.txt',
      arrange: async (root: string, outside: string) => {
        await run(root, [writer(root, 'old', 'delete', recorded)]);
        await save(outside, { 'x.txt': 'x' });
        await rm(join(root, 'out'), { recursive: true });
        await symlink(outside, join(root, 'out'));
      },
    },
    {
      link: 'a parent of its folder, which was a link at the run',
      path: 'far/out/x.txt',
      arrange: async (root: string, outside: string) => {
        await symlink(outside, join(root, 'far'));
        await run(root, [
          writer(root, 'old', 'delete', { 'far/out/x.txt': 'x' }),
        ]);
      },
    },
    {
      link: 'the file itself',
      path: 'x.txt',
      arrange: async (root: string, outside: string) => {
        await save(outside, { 'x.txt': 'x' });
        await symlink(join(outside, 'x.txt'), join(root, 'x.txt'));
        await run(root, [writer(root, 'old', 'delete', { 'x.txt': 'x' })]);
      },
    },
    {
      link: 'its folder, with a link back to a file in the root',
      path: 'far/x.txt',
      arrange: async (root: string, outside: string) => {
        await save(root, { 'mine.txt': 'x' });
        await symlink(outside, join(root, 'far'));
        await symlink(join(root, 'mine.txt'), join(outside, 'x.txt'));
        await run(root, [writer(root, 'old', 'delete', { 'far/x.txt': 'x' })]);
      },
    },
  ],
  ({ link, path, arrange }) =>
    test(`a recorded file that is outside the root through a symbolic link stays with its record: ${link}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await using outside = await new TemporaryFiles().directory('outside-');
      await arrange(root.path, outside.path);
      const before = await readdir(outside.path, { recursive: true });

      // Act
      const planned = await over(root.path, []).planPrune();
      const events = await prune(root.path, []);

      // Assert
      assert.deepEqual(events, [
        {
          type: 'file',
          stage: 'old',
          file: { action: 'leave', path, why: 'outside' },
        },
      ]);
      assert.equal(
        planned.toString(),
        `old: leave "${path}": outside the root`,
      );
      assert.equal(await text(root.path, path), 'x');
      assert.deepEqual(
        await readdir(outside.path, { recursive: true }),
        before,
      );
      assert.deepEqual(Object.keys(await saved(root.path)), ['old']);
    }),
);

test('a held file whose folder is outside the root by now, behind a link, stays with its record', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await using outside = await new TemporaryFiles().directory('outside-');
  await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
  const path = await heldByKilledPrune(root.path);
  const moved = join(outside.path, 'out');
  await rename(join(root.path, 'out'), moved);
  await symlink(moved, join(root.path, 'out'));

  // Act
  const planned = await over(root.path, []).planPrune();
  const events = await prune(root.path, []);

  // Assert
  assert.equal(planned.toString(), `a: leave "${path}": outside the root`);
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'a',
      file: { action: 'leave', path, why: 'outside' },
    },
  ]);
  assert.equal(await text(moved, basename(path)), 'x');
  assert.deepEqual(Object.keys(await saved(root.path)), ['a']);
});

void test.each(
  [
    {
      use: 'the retained output of a declared stage, whose folder was renamed with a link from the old name',
      by: 'new',
      paths: { old: 'runs/x.txt', kept: 'rankings/x.txt' },
      declares: true,
      outputs: ['rankings/x.txt'],
      link: async (root: string) => {
        await rename(join(root, 'runs'), join(root, 'rankings'));
        await symlink('rankings', join(root, 'runs'));
      },
    },
    {
      use: 'in an output folder that a declared stage names by a link',
      by: 'new',
      paths: { old: 'v1/x.txt', kept: 'latest/x.txt' },
      declares: true,
      outputs: ['latest'],
      link: (root: string) => symlink('v1', join(root, 'latest')),
    },
    {
      use: 'the output of a declared stage, which is a link to the file',
      by: 'new',
      paths: { old: 'x.txt', kept: 'latest.txt' },
      declares: true,
      outputs: ['latest.txt'],
      link: (root: string) => symlink('x.txt', join(root, 'latest.txt')),
    },
    {
      use: 'the output of a declared stage under the same name, which is a link now',
      by: 'new',
      paths: { old: 'latest.txt', kept: 'latest.txt' },
      declares: true,
      outputs: ['latest.txt'],
      link: async (root: string) => {
        await rename(join(root, 'latest.txt'), join(root, 'data.txt'));
        await symlink('data.txt', join(root, 'latest.txt'));
      },
    },
    {
      use: 'a link in an output folder of a declared stage that leads out of the folder',
      by: 'new',
      paths: { old: 'out/x.txt', kept: 'out/x.txt' },
      declares: true,
      outputs: ['out'],
      link: async (root: string) => {
        await rename(join(root, 'out/x.txt'), join(root, 'data.txt'));
        await symlink('../data.txt', join(root, 'out/x.txt'));
      },
    },
    {
      use: 'a link that leads into an output folder of a declared stage',
      by: 'new',
      paths: { old: 'x.txt', kept: 'out/x.txt' },
      declares: true,
      outputs: ['out'],
      link: async (root: string) => {
        await mkdir(join(root, 'out'));
        await rename(join(root, 'x.txt'), join(root, 'out/x.txt'));
        await symlink('out/x.txt', join(root, 'x.txt'));
      },
    },
    {
      use: 'the retained output of an undeclared stage under the same name, which is a link now',
      by: 'new',
      paths: { old: 'latest.txt', kept: 'latest.txt' },
      declares: false,
      outputs: ['latest.txt'],
      link: async (root: string) => {
        await rename(join(root, 'latest.txt'), join(root, 'data.txt'));
        await symlink('data.txt', join(root, 'latest.txt'));
      },
    },
    {
      use: 'the retained output of an undeclared stage under another name',
      by: 'new',
      paths: { old: 'runs/x.txt', kept: 'rankings/x.txt' },
      declares: false,
      outputs: ['rankings/x.txt'],
      link: async (root: string) => {
        await rename(join(root, 'runs'), join(root, 'rankings'));
        await symlink('rankings', join(root, 'runs'));
      },
    },
  ],
  ({ use, by, paths, declares, outputs, link }) =>
    test(`a recorded file is used, whatever name reaches it, when it is ${use}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [
        writer(root.path, 'old', 'delete', { [paths.old]: 'x' }),
      ]);
      await link(root.path);
      const kept = writer(
        root.path,
        by,
        'retain',
        { [paths.kept]: 'x' },
        { outputs },
      );
      if (!declares) await run(root.path, [kept]);

      // Act
      const events = await prune(root.path, declares ? [kept] : []);

      // Assert
      assert.deepEqual(
        events.filter((event) => event.type === 'file'),
        [
          {
            type: 'file',
            stage: 'old',
            file: { action: 'leave', path: paths.old, why: 'used', by },
          },
        ],
      );
      assert.equal(await text(root.path, paths.kept), 'x');
      assert.equal(await text(root.path, paths.old), 'x');
    }),
);

test('a prune of a root that is itself reached through a symbolic link deletes as it does without the link', async () => {
  // Arrange
  await using real = await new TemporaryFiles().directory('prune-', { files });
  await using links = await new TemporaryFiles().directory('links-');
  const root = join(links.path, 'root');
  await symlink(real.path, root);
  await run(root, [writer(root, 'old', 'delete', recorded)]);

  // Act
  const events = await prune(root, []);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'old',
      file: { action: 'delete', path: 'out/x.txt' },
    },
    { type: 'forget', stage: 'old' },
  ]);
  assert.deepEqual(await written(real.path), []);
});

test('a file that two pruned stages record under two names is listed once, and deleted once', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
  await symlink('out', join(root.path, 'alias'));
  await run(root.path, [
    writer(root.path, 'b', 'delete', { 'alias/x.txt': 'x' }),
  ]);
  const file = { action: 'delete', path: 'out/x.txt' };

  // Act
  const planned = await steps(root.path, []);
  const events = await prune(root.path, []);

  // Assert
  assert.deepEqual(planned, [
    { stage: 'a', entry: 'forget', policy: 'delete', files: [file] },
    { stage: 'b', entry: 'forget', policy: 'delete', files: [] },
  ]);
  assert.deepEqual(events, [
    { type: 'file', stage: 'a', file },
    { type: 'forget', stage: 'a' },
    { type: 'forget', stage: 'b' },
  ]);
  assert.deepEqual(await written(root.path), []);
});

// Resolves in the turn in which someone has read the file, or has followed the
// link. The disk tells it: a read moves an access time that is older than the
// last write, also where the disk skips the other updates (relatime). The first
// read is the test's own: a disk that keeps no access times fails here.
async function nextRead(file: string, signal: AbortSignal): Promise<void> {
  lutimesSync(file, 0, 1);
  readFileSync(file);
  assert.notEqual(
    lstatSync(file).atimeMs,
    0,
    'the disk of the temporary folder keeps no access times (noatime)',
  );
  lutimesSync(file, 0, 1);
  while (lstatSync(file).atimeMs === 0)
    await setImmediate(undefined, { signal });
}

// Prunes a root whose lock records the retain stage "kept" and then
// out/x.txt, and acts once the prune has read the bytes that it decides the
// file by, before it deletes it. The event of "kept" says that the prune has
// decided every file once and now deletes; it reads nothing until the next one
// is asked for. Gives the events after that one.
async function pruneThatMeets(
  root: string,
  signal: AbortSignal,
  act: () => void | Promise<void>,
): Promise<PruneEvent[]> {
  const events = over(root, []).prune()[Symbol.asyncIterator]();
  const first = await events.next();
  assert.deepEqual(first.value, { type: 'retain', stage: 'kept' });
  const [, rest] = await Promise.all([
    nextRead(join(root, 'out/x.txt'), signal).then(act),
    Array.fromAsync(events),
  ]);
  return rest;
}

void test.each(
  [
    { file: 'with the same bytes', content: 'x', hardLink: false },
    { file: 'with other bytes', content: 'not yours', hardLink: false },
    { file: 'that is a hard link to it', content: 'x', hardLink: true },
  ],
  ({ file, content, hardLink }) =>
    test(`a folder that becomes a link out of the root once its file is decided costs no outside file ${file}`, async (t) => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await using outside = await new TemporaryFiles().directory('outside-', {
        files: { 'x.txt': content },
      });
      await run(root.path, [
        writer(root.path, 'kept', 'retain', retainedOutput),
        writer(root.path, 'old', 'delete', recorded),
      ]);
      if (hardLink) {
        await rm(join(outside.path, 'x.txt'));
        await link(join(root.path, 'out/x.txt'), join(outside.path, 'x.txt'));
      }

      // Act
      const events = await pruneThatMeets(root.path, t.signal, () => {
        renameSync(join(root.path, 'out'), join(root.path, 'was'));
        symlinkSync(outside.path, join(root.path, 'out'));
      });

      // Assert
      assert.deepEqual(await readdir(outside.path), ['x.txt']);
      assert.equal(await text(outside.path, 'x.txt'), content);
      assert.equal(await text(root.path, 'was/x.txt'), 'x');
      assert.deepEqual(events, [
        {
          type: 'file',
          stage: 'old',
          file: { action: 'leave', path: 'out/x.txt', why: 'outside' },
        },
      ]);
      assert.deepEqual(Object.keys(await saved(root.path)), ['kept', 'old']);
    }),
);

void test.each(
  [
    {
      change: 'is replaced',
      act: (file: string) => {
        writeFileSync(`${file}.new`, 'y');
        renameSync(`${file}.new`, file);
      },
      left: ['x.txt'],
    },
    {
      change: 'is edited in place',
      act: (file: string) => {
        writeFileSync(file, 'y');
      },
      left: ['x.txt'],
    },
    {
      change: 'is replaced by a link to other bytes',
      act: (file: string) => {
        writeFileSync(`${file}.new`, 'y');
        rmSync(file);
        symlinkSync('x.txt.new', file);
      },
      left: ['x.txt', 'x.txt.new'],
    },
  ],
  ({ change, act, left }) =>
    test(`a file that ${change} once it is decided stays with its new bytes, as modified`, async (t) => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [
        writer(root.path, 'kept', 'retain', retainedOutput),
        writer(root.path, 'old', 'delete', recorded),
      ]);

      // Act
      const events = await pruneThatMeets(root.path, t.signal, () => {
        act(join(root.path, 'out/x.txt'));
      });

      // Assert
      assert.deepEqual((await readdir(join(root.path, 'out'))).sort(), left);
      assert.equal(await text(root.path, 'out/x.txt'), 'y');
      assert.deepEqual(events, [
        {
          type: 'file',
          stage: 'old',
          file: { action: 'leave', path: 'out/x.txt', why: 'modified' },
        },
      ]);
      assert.deepEqual(Object.keys(await saved(root.path)), ['kept', 'old']);
    }),
);

test('a file that a folder replaces once it is decided counts as absent, and the folder stays', async (t) => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [
    writer(root.path, 'kept', 'retain', retainedOutput),
    writer(root.path, 'old', 'delete', recorded),
  ]);
  const file = join(root.path, 'out/x.txt');

  // Act
  const events = await pruneThatMeets(root.path, t.signal, () => {
    rmSync(file);
    mkdirSync(file);
    writeFileSync(join(file, 'mine.txt'), 'mine');
  });

  // Assert
  assert.deepEqual(events, [{ type: 'forget', stage: 'old' }]);
  assert.deepEqual(await written(root.path), [
    'kept.txt',
    'out/x.txt/mine.txt',
  ]);
});

test('a recorded link that someone else deletes once it is decided counts as absent', async (t) => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  const file = join(await realpath(root.path), 'out/x.txt');
  await save(root.path, { 'mine.txt': 'x' });
  await mkdir(dirname(file));
  await symlink('../mine.txt', file);
  await run(root.path, [
    writer(root.path, 'kept', 'retain', retainedOutput),
    writer(root.path, 'old', 'delete', recorded),
  ]);

  // Its last look at the link and the rename that takes it follow each other, so
  // the process that prunes deletes the link just before its own rename.
  const pruning = new NodeCommand(
    `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { rename } = fs.promises;
    fs.promises.rename = (from, to) => {
      if (from === ${JSON.stringify(file)}) fs.rmSync(from);
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { Pipeline } = await import(${JSON.stringify(new URL('./index.ts', import.meta.url).href)});
    const pipeline = new Pipeline({
      root: ${JSON.stringify(root.path)},
      lock: ${JSON.stringify(lockName)},
      stages: [],
    });
    const events = await Array.fromAsync(pipeline.prune());
    process.stdout.write(JSON.stringify(events));
  `,
    { name: 'prune that meets', env: process.env, clock: globalThis },
  );

  // Act
  const { exitCode, stderr, stdout } = await pruning.run({ signal: t.signal });

  // Assert
  assert.equal(exitCode, 0, stderr);
  assert.deepEqual(JSON.parse(stdout), [
    { type: 'retain', stage: 'kept' },
    { type: 'forget', stage: 'old' },
  ]);
  await assert.rejects(lstat(file), { code: 'ENOENT' });
  assert.equal(await text(root.path, 'mine.txt'), 'x');
});

test('a recorded link goes, and the file that it leads to stays when no stage records it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await save(root.path, { 'mine.txt': 'x' });
  await symlink('mine.txt', join(root.path, 'x.txt'));
  await run(root.path, [writer(root.path, 'old', 'delete', { 'x.txt': 'x' })]);

  // Act
  await prune(root.path, []);

  // Assert
  const left = await readdir(root.path);
  assert.ok(!left.includes('x.txt'));
  assert.equal(await text(root.path, 'mine.txt'), 'x');
});

void test.each(
  [
    { order: 'sorts before it', link: 'a.txt', file: 'b.txt', linkedBy: 's' },
    { order: 'sorts after it', link: 'latest', file: 'a.txt', linkedBy: 's' },
    { order: 'is of a later stage', link: 'l', file: 'a.txt', linkedBy: 't' },
  ],
  ({ order, link, file, linkedBy }) =>
    test(`a recorded link and the recorded file that it leads to both go, as the plan says, when the link ${order}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      const stage = (name: string, outputs: readonly string[]): Stage => ({
        ...writer(root.path, name, 'delete', {}, { outputs }),
        run: async () => {
          if (outputs.includes(file)) await save(root.path, { [file]: 'x' });
          if (outputs.includes(link))
            await symlink(file, join(root.path, link));
        },
      });
      await run(
        root.path,
        linkedBy === 's'
          ? [stage('s', [file, link])]
          : [stage('s', [file]), stage(linkedBy, [link])],
      );

      // Act
      const planned = await steps(root.path, []);
      const events = await prune(root.path, []);

      // Assert
      const deletions = [link, file]
        .sort()
        .map((path) => ({ action: 'delete', path }));
      assert.deepEqual(
        planned.flatMap((step) => (step.policy === 'delete' ? step.files : [])),
        deletions,
      );
      assert.deepEqual(
        events.flatMap((event) => (event.type === 'file' ? [event.file] : [])),
        deletions,
      );
      const left = await readdir(root.path);
      assert.ok(!left.includes(link));
      assert.ok(!left.includes(file));
      assert.deepEqual(await saved(root.path), {});
    }),
);

test('a recorded link that leads to a file that a declared stage reads is used by it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await save(root.path, { 'mine.txt': 'x' });
  await symlink('mine.txt', join(root.path, 'x.txt'));
  await run(root.path, [writer(root.path, 'old', 'delete', { 'x.txt': 'x' })]);

  // Act
  const events = await prune(root.path, [
    writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['mine.txt'] }),
  ]);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'old',
      file: { action: 'leave', path: 'x.txt', why: 'used', by: 'b' },
    },
  ]);
  assert.equal(await readlink(join(root.path, 'x.txt')), 'mine.txt');
});

test('a recorded link goes with its deleted target, also when it goes through a linked folder and then up', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await mkdir(join(root.path, 'out/deep'), { recursive: true });
  await symlink('out/deep', join(root.path, 'sub'));
  await run(root.path, [
    {
      ...writer(
        root.path,
        'a',
        'delete',
        {},
        { outputs: ['out/x.txt', 'out/z.txt'] },
      ),
      run: async () => {
        await save(root.path, recorded);
        await symlink('../sub/../x.txt', join(root.path, 'out/z.txt'));
      },
    },
  ]);

  // Act
  const planned = await steps(root.path, []);
  const events = await prune(root.path, []);

  // Assert
  const deletions = ['out/x.txt', 'out/z.txt'].map((path) => ({
    action: 'delete',
    path,
  }));
  assert.deepEqual(planned, [
    { stage: 'a', entry: 'forget', policy: 'delete', files: deletions },
  ]);
  assert.deepEqual(events, [
    ...deletions.map((file) => ({ type: 'file', stage: 'a', file })),
    { type: 'forget', stage: 'a' },
  ]);
  assert.deepEqual(await readdir(join(root.path, 'out')), ['deep']);
});

const twoCases = {
  skip:
    process.platform === 'linux'
      ? false
      : 'the disk of macOS and of Windows takes x and X for one name',
};

test(
  'a way goes on through a link to a name that differs in letter case only',
  twoCases,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await run(root.path, [writer(root.path, 'a', 'delete', recorded)]);
    const path = await heldByKilledPrune(root.path);
    await symlink('out/l', join(root.path, 'in'));
    await symlink('L', join(root.path, 'out/l'));
    await symlink('x.txt', join(root.path, 'out/L'));

    // Act
    const events = await prune(root.path, [
      writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['in'] }),
    ]);

    // Assert
    assert.deepEqual(events, [
      {
        type: 'file',
        stage: 'a',
        file: { action: 'leave', path, why: 'used', by: 'b' },
      },
    ]);
    assert.equal(await text(root.path, path), 'x');
  },
);

test(
  'a recorded link to a missing file stays when the prune deleted a file whose name differs in letter case only',
  twoCases,
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    const outputs = ['out/X.txt', 'out/x.txt', 'out/y.txt'];
    await run(root.path, [
      {
        ...writer(root.path, 'a', 'delete', {}, { outputs }),
        run: async () => {
          await save(root.path, { ...recorded, 'out/X.txt': 'x' });
          await symlink('X.txt', join(root.path, 'out/y.txt'));
        },
      },
    ]);
    await rm(join(root.path, 'out/X.txt'));

    // Act
    const planned = await over(root.path, []).planPrune();
    await prune(root.path, []);

    // Assert
    assert.equal(
      planned.toString(),
      'a: delete "out/x.txt"\na: leave "out/y.txt": modified',
    );
    assert.deepEqual(await readdir(join(root.path, 'out')), ['y.txt']);
  },
);

test(
  'an input that is a hard link to a recorded link uses that link',
  {
    skip:
      process.platform === 'linux'
        ? false
        : 'link() of macOS follows a symbolic link',
  },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files,
    });
    await save(root.path, { 'mine.txt': 'x' });
    await symlink('mine.txt', join(root.path, 'x.txt'));
    await run(root.path, [
      writer(root.path, 'old', 'delete', { 'x.txt': 'x' }),
    ]);
    await link(join(root.path, 'x.txt'), join(root.path, 'in'));
    await rm(join(root.path, 'mine.txt'));

    // Act
    const planned = await over(root.path, [
      writer(root.path, 'b', 'delete', { b: 'b' }, { inputs: ['in'] }),
    ]).planPrune();

    // Assert
    assert.equal(planned.toString(), 'old: leave "x.txt": used by "b"');
  },
);

test('a recorded link that leads to nothing stays with its record as modified, because its bytes cannot be read', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await save(root.path, { 'mine.txt': 'x' });
  await symlink('mine.txt', join(root.path, 'x.txt'));
  await run(root.path, [writer(root.path, 'old', 'delete', { 'x.txt': 'x' })]);
  await rm(join(root.path, 'mine.txt'));

  // Act
  const planned = await over(root.path, []).planPrune();
  const events = await prune(root.path, []);

  // Assert
  assert.equal(planned.toString(), 'old: leave "x.txt": modified');
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'old',
      file: { action: 'leave', path: 'x.txt', why: 'modified' },
    },
  ]);
  assert.equal(await readlink(join(root.path, 'x.txt')), 'mine.txt');
  assert.deepEqual(Object.keys(await saved(root.path)), ['old']);
});

void test.each(
  [
    { paid: 'a-paid', targets: ['a-paid'] },
    { paid: 'z-paid', targets: ['z-paid'] },
    { paid: 'a-paid', targets: ['a-paid', 'b-free'] },
    { paid: 'z-paid', targets: ['z-paid', 'b-free'] },
  ] as const,
  ({ paid, targets }) =>
    test(`a retained file that a delete stage also records outlives a prune of ${targets.join(' and ')} and a prune of all`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [
        writer(root.path, 'b-free', 'delete', { 'x.txt': 'x' }),
      ]);
      await run(root.path, [
        writer(root.path, paid, 'retain', { 'x.txt': 'x' }),
      ]);

      // Act
      await prune(root.path, [], { targets });
      const between = await saved(root.path);
      await prune(root.path, []);

      // Assert
      assert.ok(paid in between);
      assert.ok(paid in (await saved(root.path)));
      assert.deepEqual(await written(root.path), ['x.txt']);
    }),
);

test('a retain stage that was renamed to a delete stage keeps its entry until a person deletes the file and names it', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'old', 'retain', { 'x.txt': 'x' })]);
  const renamed = [writer(root.path, 'new', 'delete', { 'x.txt': 'x' })];
  await run(root.path, renamed);

  // Act
  await prune(root.path, renamed, { targets: ['old'] });
  const whileThere = await saved(root.path);
  await rm(join(root.path, 'x.txt'));
  await prune(root.path, renamed, { targets: ['old'] });

  // Assert
  assert.deepEqual(Object.keys(whileThere), ['new', 'old']);
  assert.deepEqual(Object.keys(await saved(root.path)), ['new']);
});

test('a retained file that a stage took over under the policy of its declaration loses its old entry, also when the lock still says delete', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'old', 'retain', { 'x.txt': 'x' })]);
  await run(root.path, [writer(root.path, 'new', 'delete', { 'x.txt': 'x' })]);

  // Act
  await prune(
    root.path,
    [writer(root.path, 'new', 'retain', { 'x.txt': 'x' })],
    { targets: ['old'] },
  );

  // Assert
  assert.deepEqual(Object.keys(await saved(root.path)), ['new']);
  assert.deepEqual(await written(root.path), ['x.txt']);
});

void test.each(
  [
    { record: 'an output', now: { 'x.txt': 'x', 'y.txt': 'y' } },
    { record: 'a former output', now: { 'y.txt': 'y' } },
  ],
  ({ record, now }) =>
    test(`a file that an undeclared retain stage records as ${record} is used by it`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [
        writer(root.path, 'free', 'delete', { 'x.txt': 'x' }),
      ]);
      await run(root.path, [
        writer(root.path, 'paid', 'retain', { 'x.txt': 'x', 'y.txt': 'y' }),
      ]);
      await run(root.path, [writer(root.path, 'paid', 'retain', { ...now })]);

      // Act
      const events = await prune(root.path, []);

      // Assert
      assert.deepEqual(events[0], {
        type: 'file',
        stage: 'free',
        file: { action: 'leave', path: 'x.txt', why: 'used', by: 'paid' },
      });
      assert.deepEqual(await written(root.path), ['x.txt', 'y.txt']);
    }),
);

const generated = { 'gen.ts': 'export const generated = 1;\n' };

// A stage whose code imports the module that the stage `gen` writes.
async function importer(
  root: string,
  removalPolicy: RemovalPolicy,
  contents: Contents,
): Promise<Stage> {
  await save(root, { 'user.ts': "import './gen.ts';\n" });
  return {
    ...writer(root, 'user', removalPolicy, contents),
    code: [pathToFileURL(join(root, 'user.ts'))],
  };
}

void test.each(
  [
    {
      user: 'a declared stage',
      declares: true,
      now: { 'u.txt': 'u', 'v.txt': 'v' },
    },
    {
      user: 'a declared stage that is pruned of a dropped output itself',
      declares: true,
      now: { 'u.txt': 'u' },
    },
    {
      user: 'an undeclared retain stage',
      declares: false,
      now: { 'u.txt': 'u', 'v.txt': 'v' },
    },
  ],
  ({ user, declares, now }) =>
    test(`a file that ${user} runs as code is used by it`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      const policy = declares ? 'delete' : 'retain';
      await run(root.path, [writer(root.path, 'gen', 'delete', generated)]);
      await run(root.path, [
        await importer(root.path, policy, { 'u.txt': 'u', 'v.txt': 'v' }),
      ]);
      const after = await importer(root.path, policy, { ...now });

      // Act
      const events = await prune(root.path, declares ? [after] : []);

      // Assert
      assert.deepEqual(events[0], {
        type: 'file',
        stage: 'gen',
        file: { action: 'leave', path: 'gen.ts', why: 'used', by: 'user' },
      });
      assert.equal(await text(root.path, 'gen.ts'), generated['gen.ts']);
    }),
);

test('a file that a declared stage names as its code is used by it, also before its first run', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'gen', 'delete', generated)]);
  const user: Stage = {
    ...writer(root.path, 'user', 'delete', { 'u.txt': 'u' }),
    code: [pathToFileURL(join(root.path, 'gen.ts'))],
  };

  // Act
  const events = await prune(root.path, [user]);

  // Assert
  assert.deepEqual(events, [
    {
      type: 'file',
      stage: 'gen',
      file: { action: 'leave', path: 'gen.ts', why: 'used', by: 'user' },
    },
  ]);
});

void test.each([{ version: 1 }, { version: 2 }], ({ version }) =>
  test(`the refusal of a lock of format ${version} says what to do next`, async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('prune-', {
      files: { ...files, [lockName]: JSON.stringify({ version, stages: {} }) },
    });

    // Act
    const refused = over(root.path, []).plan();

    // Assert
    await assert.rejects(refused, {
      name: 'LockFileError',
      message: `The lock file ${lockName} is of format ${version}, and this version of the package reads only format 3: convert it once as "Commit the lock file" of the README of @zukhruf/incremental says, or delete it, and every stage runs again`,
    });
  }),
);
