import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  chmod,
  link,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, relative } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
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

const recorded = { 'out/x.txt': 'x' };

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

// A signal that acts once at the last point where a prune asks its host before
// it deletes: the bytes of the first file are read and its fate is decided.
// The first question comes before the stage.
function signalThatActsBeforeTheDelete(act: () => void): AbortSignal {
  const { signal } = new AbortController();
  let questions = 0;
  signal.throwIfAborted = () => {
    questions += 1;
    if (questions === 2) act();
  };
  return signal;
}

void test.each(
  [
    { file: 'with the same bytes', content: 'x', hardLink: false },
    { file: 'with other bytes', content: 'not yours', hardLink: false },
    { file: 'that is a hard link to it', content: 'x', hardLink: true },
  ],
  ({ file, content, hardLink }) =>
    test(`a folder that becomes a link out of the root once its file is decided costs no outside file ${file}`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await using outside = await new TemporaryFiles().directory('outside-', {
        files: { 'x.txt': content },
      });
      await run(root.path, [writer(root.path, 'old', 'delete', recorded)]);
      if (hardLink) {
        await rm(join(outside.path, 'x.txt'));
        await link(join(root.path, 'out/x.txt'), join(outside.path, 'x.txt'));
      }
      const signal = signalThatActsBeforeTheDelete(() => {
        renameSync(join(root.path, 'out'), join(root.path, 'was'));
        symlinkSync(outside.path, join(root.path, 'out'));
      });

      // Act
      const events = await Array.fromAsync(
        over(root.path, []).prune({ signal }),
      );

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
      assert.deepEqual(Object.keys(await saved(root.path)), ['old']);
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
    test(`a file that ${change} once it is decided stays with its new bytes, as modified`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('prune-', {
        files,
      });
      await run(root.path, [writer(root.path, 'old', 'delete', recorded)]);
      const signal = signalThatActsBeforeTheDelete(() => {
        act(join(root.path, 'out/x.txt'));
      });

      // Act
      const events = await Array.fromAsync(
        over(root.path, []).prune({ signal }),
      );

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
      assert.deepEqual(Object.keys(await saved(root.path)), ['old']);
    }),
);

test('a file that a folder replaces once it is decided counts as absent, and the folder stays', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'old', 'delete', recorded)]);
  const file = join(root.path, 'out/x.txt');
  const signal = signalThatActsBeforeTheDelete(() => {
    rmSync(file);
    mkdirSync(file);
    writeFileSync(join(file, 'mine.txt'), 'mine');
  });

  // Act
  const events = await Array.fromAsync(over(root.path, []).prune({ signal }));

  // Assert
  assert.deepEqual(events, [{ type: 'forget', stage: 'old' }]);
  assert.deepEqual(await written(root.path), ['out/x.txt/mine.txt']);
});

test('a file that someone else deletes once it is decided counts as absent', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('prune-', { files });
  await run(root.path, [writer(root.path, 'old', 'delete', recorded)]);
  const signal = signalThatActsBeforeTheDelete(() => {
    rmSync(join(root.path, 'out/x.txt'));
  });

  // Act
  const events = await Array.fromAsync(over(root.path, []).prune({ signal }));

  // Assert
  assert.deepEqual(events, [{ type: 'forget', stage: 'old' }]);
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
