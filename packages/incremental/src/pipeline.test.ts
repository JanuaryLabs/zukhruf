import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import {
  type Input,
  InvalidPipelineError,
  Pipeline,
  type Stage,
} from './index.ts';

function stage(
  name: string,
  declared: {
    readonly inputs?: readonly Input[];
    readonly outputs?: readonly string[];
    readonly trigger?: Stage['trigger'];
  },
): Stage {
  return {
    name,
    trigger: declared.trigger ?? 'automatic',
    removalPolicy: 'delete',
    inputs: declared.inputs ?? [],
    outputs: declared.outputs ?? [],
    definition: null,
    code: [new URL(import.meta.url)],
    run: () => Promise.reject(new Error(`${name} ran`)),
  };
}

function pipeline(stages: readonly Stage[], lock = 'incremental.lock.json') {
  return new Pipeline({
    root: import.meta.dirname,
    lock,
    stages,
  });
}

function runOrder(stages: readonly Stage[]): string[] {
  return pipeline(stages)
    .graph()
    .nodes.flatMap((node) => (node.kind === 'stage' ? [node.name] : []));
}

function problemsOf(build: () => unknown): readonly string[] {
  let problems: readonly string[] = [];
  assert.throws(build, (error: unknown) => {
    if (!(error instanceof InvalidPipelineError)) return false;
    problems = error.problems;
    return true;
  });
  return problems;
}

test('the constructor names every problem of one list at once', () => {
  // Arrange
  const stages = [
    stage('a', { outputs: ['out/a.txt'] }),
    stage('a', { outputs: ['out/b.txt'] }),
    stage('b', { outputs: ['out/b.txt'] }),
    stage('c', { outputs: ['tables', 'tables/t.csv'] }),
    stage('d', { inputs: ['../secrets.txt'], outputs: ['/tmp/d.txt'] }),
  ];

  // Act
  const problems = problemsOf(() => pipeline(stages));

  // Assert
  assert.deepEqual(problems, [
    '2 stages are named "a"',
    'the input "../secrets.txt" of "d" goes outside the root through ".."',
    'the output "/tmp/d.txt" of "d" is absolute',
    '"a" and "b" both write "out/b.txt"',
    'the output "tables/t.csv" of "c" is inside the output "tables" of "c"',
  ]);
});

void test.each(
  [
    {
      refused: 'a name used twice',
      stages: [stage('x', {}), stage('x', {}), stage('x', {})],
      problems: ['3 stages are named "x"'],
    },
    {
      refused: 'two stages that write one path',
      stages: [
        stage('a', { outputs: ['runs/a.txt'] }),
        stage('b', { outputs: ['runs/a.txt/'] }),
      ],
      problems: ['"a" and "b" both write "runs/a.txt"'],
    },
    {
      refused: 'an output inside the folder output of another stage',
      stages: [
        stage('a', { outputs: ['runs/a/b.txt'] }),
        stage('b', { outputs: ['runs'] }),
      ],
      problems: [
        'the output "runs/a/b.txt" of "a" is inside the output "runs" of "b"',
      ],
    },
    {
      refused: 'one output declared twice by its stage',
      stages: [stage('a', { outputs: ['runs/a.txt', './runs//a.txt'] })],
      problems: ['"a" declares the output "runs/a.txt" twice'],
    },
    {
      refused: 'an input that leaves the root',
      stages: [stage('a', { inputs: ['data/../../x.txt'] })],
      problems: [
        'the input "data/../../x.txt" of "a" goes outside the root through ".."',
      ],
    },
    {
      refused: 'a glob that leaves the root',
      stages: [stage('a', { inputs: [{ glob: '../corpus/*.jsonl' }] })],
      problems: [
        'the input "../corpus/*.jsonl" of "a" goes outside the root through ".."',
      ],
    },
    {
      refused: 'a Windows absolute output',
      stages: [stage('a', { outputs: ['C:\\runs\\a.txt'] })],
      problems: ['the output "C:\\runs\\a.txt" of "a" is absolute'],
    },
    {
      refused: 'the root itself as an output',
      stages: [stage('a', { outputs: ['./'] })],
      problems: ['the output "./" of "a" is the root itself'],
    },
    {
      refused: 'a stage that reads its own output',
      stages: [
        stage('judge', { inputs: ['judgments'], outputs: ['judgments'] }),
      ],
      problems: [
        '"judge" reads "judgments", which overlaps its own output "judgments"',
      ],
    },
    {
      refused: 'a stage whose glob reads its own output folder',
      stages: [
        stage('judge', {
          inputs: [{ glob: 'judgments/*.json' }],
          outputs: ['judgments'],
        }),
      ],
      problems: [
        '"judge" reads the glob "judgments/*.json", which overlaps its own output "judgments"',
      ],
    },
    {
      refused: 'a cycle of two automatic stages',
      stages: [
        stage('a', { inputs: ['b.txt'], outputs: ['a.txt'] }),
        stage('b', { inputs: ['a.txt'], outputs: ['b.txt'] }),
      ],
      problems: ['a cycle: "a" -> "b" -> "a"'],
    },
    {
      refused: 'a cycle through a manual stage',
      stages: [
        stage('score', { inputs: ['judgments'], outputs: ['filled.json'] }),
        stage('judge', {
          trigger: 'manual',
          inputs: ['filled.json'],
          outputs: ['judgments'],
        }),
      ],
      problems: ['a cycle: "score" -> "judge" -> "score"'],
    },
    {
      refused: 'a cycle of three stages, behind a stage that is not in it',
      stages: [
        stage('feed', { outputs: ['in.txt'] }),
        stage('a', { inputs: ['in.txt', 'c.txt'], outputs: ['a.txt'] }),
        stage('b', { inputs: ['a.txt'], outputs: ['b.txt'] }),
        stage('c', { inputs: ['b.txt'], outputs: ['c.txt'] }),
      ],
      problems: ['a cycle: "a" -> "b" -> "c" -> "a"'],
    },
    {
      refused: 'two separate cycles',
      stages: [
        stage('a', { inputs: ['b.txt'], outputs: ['a.txt'] }),
        stage('b', { inputs: ['a.txt'], outputs: ['b.txt'] }),
        stage('c', { inputs: ['d.txt'], outputs: ['c.txt'] }),
        stage('d', { inputs: ['c.txt'], outputs: ['d.txt'] }),
      ],
      problems: ['a cycle: "a" -> "b" -> "a"', 'a cycle: "c" -> "d" -> "c"'],
    },
  ],
  ({ refused, stages, problems }) =>
    test(`the constructor refuses ${refused}`, () => {
      // Act, Assert
      assert.deepEqual(
        problemsOf(() => pipeline(stages)),
        problems,
      );
    }),
);

test('the constructor refuses a lock path outside the root', () => {
  // Act
  const problems = problemsOf(() => pipeline([], '../incremental.lock.json'));

  // Assert
  assert.deepEqual(problems, [
    'the lock "../incremental.lock.json" goes outside the root through ".."',
  ]);
});

void test.each(
  [
    {
      order:
        'a reader declared first runs after the stage that writes its file',
      stages: [
        stage('score', { inputs: ['runs/a.txt'] }),
        stage('run', { outputs: ['runs/a.txt'] }),
      ],
      expected: ['run', 'score'],
    },
    {
      order: 'stages with no file between them keep the order of the list',
      stages: [
        stage('c', { inputs: ['x.txt'] }),
        stage('a', { outputs: ['y.txt'] }),
        stage('b', { inputs: ['z.txt'] }),
      ],
      expected: ['c', 'a', 'b'],
    },
    {
      order: 'a folder output orders a reader of a file inside it',
      stages: [
        stage('score', { inputs: ['judgments/q1.json'] }),
        stage('judge', { outputs: ['judgments'] }),
      ],
      expected: ['judge', 'score'],
    },
    {
      order: 'a file output orders a reader of the folder that holds it',
      stages: [
        stage('score', { inputs: ['runs'] }),
        stage('run', { outputs: ['runs/bm25.txt'] }),
      ],
      expected: ['run', 'score'],
    },
    {
      order: 'a folder output orders a glob reader of its files',
      stages: [
        stage('score', {
          inputs: [
            { glob: 'judgments/*.json', exclude: ['judgments/*.batch.json'] },
          ],
        }),
        stage('judge', { outputs: ['judgments'] }),
      ],
      expected: ['judge', 'score'],
    },
    {
      order: 'a folder output below a glob reader’s literal base orders it',
      stages: [
        stage('score', { inputs: [{ glob: 'judgments/**/*.json' }] }),
        stage('judge', { outputs: ['judgments/scifact'] }),
      ],
      expected: ['judge', 'score'],
    },
    {
      order: 'a glob that cannot match an output does not order its reader',
      stages: [
        stage('score', { inputs: [{ glob: 'runs/*.txt' }] }),
        stage('run', { outputs: ['scores/a.txt'] }),
      ],
      expected: ['score', 'run'],
    },
    {
      order: 'a path that only shares a name prefix does not order its reader',
      stages: [
        stage('score', { inputs: ['runs/a.txt'] }),
        stage('run', { outputs: ['run'] }),
      ],
      expected: ['score', 'run'],
    },
    {
      order:
        'paths are compared after "./", "//" and a trailing "/" are dropped',
      stages: [
        stage('score', { inputs: ['./runs//a.txt'] }),
        stage('run', { outputs: ['runs/'] }),
      ],
      expected: ['run', 'score'],
    },
    {
      order: 'a manual stage orders the readers of its outputs',
      stages: [
        stage('score', { inputs: ['judgments'] }),
        stage('judge', { trigger: 'manual', outputs: ['judgments'] }),
      ],
      expected: ['judge', 'score'],
    },
    {
      order: 'of the stages that are ready, the one declared first runs first',
      stages: [
        stage('score', { inputs: ['runs/a.txt'] }),
        stage('run', { outputs: ['runs/a.txt'] }),
        stage('report', {}),
      ],
      expected: ['run', 'score', 'report'],
    },
  ],
  ({ order, stages, expected }) =>
    test(`the order: ${order}`, () => {
      // Act, Assert
      assert.deepEqual(runOrder(stages), expected);
    }),
);

test('the graph draws the stages in run order and the files between them', () => {
  // Arrange
  const stages = [
    stage('score', {
      inputs: [
        'runs/bm25.txt',
        { glob: 'judgments/*.json', exclude: ['judgments/*.batch.json'] },
      ],
      outputs: ['scores/bm25.txt'],
    }),
    stage('judge', {
      trigger: 'manual',
      inputs: ['runs/bm25.txt'],
      outputs: ['judgments'],
    }),
    stage('run:bm25', {
      inputs: [{ glob: 'corpus/*.jsonl', exclude: ['corpus/draft-*.jsonl'] }],
      outputs: ['runs/bm25.txt'],
    }),
  ];

  // Act
  const graph = pipeline(stages).graph();

  // Assert
  assert.equal(
    graph.toMermaid(),
    [
      'flowchart TD',
      '  s0["run:bm25"]',
      '  s1[\\"judge"/]',
      '  s2["score"]',
      '  f3[/"runs/bm25.txt"/]',
      '  f4[/"judgments"/]',
      '  f5[/"scores/bm25.txt"/]',
      '  f6[/"corpus/*.jsonl except corpus/draft-*.jsonl"/]',
      '  s0 --> f3',
      '  s1 --> f4',
      '  s2 --> f5',
      '  f6 --> s0',
      '  f3 --> s1',
      '  f3 --> s2',
      '  f4 --> s2',
    ].join('\n'),
  );
  assert.deepEqual(
    graph.edges.map(({ from, to, role }) => [
      from.kind === 'stage' ? from.name : from.path,
      role,
      to.kind === 'stage' ? to.name : to.path,
    ]),
    [
      ['run:bm25', 'writes', 'runs/bm25.txt'],
      ['judge', 'writes', 'judgments'],
      ['score', 'writes', 'scores/bm25.txt'],
      [
        { glob: 'corpus/*.jsonl', exclude: ['corpus/draft-*.jsonl'] },
        'reads',
        'run:bm25',
      ],
      ['runs/bm25.txt', 'reads', 'judge'],
      ['runs/bm25.txt', 'reads', 'score'],
      ['judgments', 'reads', 'score'],
    ],
  );
});

test('the Mermaid labels keep quotes, "#" and angle brackets as text', () => {
  // Arrange
  const stages = [stage('say "hi" #1 <now>', { inputs: ['a#b.txt'] })];

  // Act
  const mermaid = pipeline(stages).graph().toMermaid();

  // Assert
  assert.equal(
    mermaid,
    [
      'flowchart TD',
      '  s0["say #quot;hi#quot; #35;1 #lt;now#gt;"]',
      '  f1[/"a#35;b.txt"/]',
      '  f1 --> s0',
    ].join('\n'),
  );
});

test('a stage with no code module cannot be written', () => {
  // Arrange
  const declared: Stage = {
    name: 'a',
    trigger: 'automatic',
    removalPolicy: 'delete',
    inputs: [],
    outputs: [],
    definition: null,
    // @ts-expect-error a stage has at least one code module
    code: [],
    run: () => Promise.resolve(),
  };

  // Act, Assert
  assert.equal(declared.name, 'a');
});

test('a stage with no removal policy cannot be written', () => {
  // Arrange
  // @ts-expect-error a stage says what happens to its outputs when it goes
  const declared: Stage = {
    name: 'a',
    trigger: 'automatic',
    inputs: [],
    outputs: [],
    definition: null,
    code: [new URL(import.meta.url)],
    run: () => Promise.resolve(),
  };

  // Act, Assert
  assert.equal(declared.name, 'a');
});

test('the constructor names each stage whose removal policy is not one of the two, as a stage that was built without types can have', () => {
  // Arrange
  const without = stage('without', {});
  Reflect.deleteProperty(without, 'removalPolicy');
  const misspelt = stage('misspelt', {});
  Reflect.set(misspelt, 'removalPolicy', 'Retain');

  // Act
  const problems = problemsOf(() => pipeline([without, misspelt]));

  // Assert
  assert.deepEqual(problems, [
    'the removal policy of "without" is undefined, not "delete" or "retain"',
    `the removal policy of "misspelt" is 'Retain', not "delete" or "retain"`,
  ]);
});

// 'café' in Latin-1: a name that is not UTF-8, and what Node decodes it to.
const latin1 = Buffer.from('caf\xe9', 'latin1');
const decoded = latin1.toString();
const anyBytes = {
  skip:
    process.platform === 'linux'
      ? false
      : 'the disk of macOS and of Windows holds no name that is not UTF-8',
};

// Builds a pipeline in a process of its own, since a working folder is of the
// whole process, and runs its one stage, which writes x.txt into the root. The
// root is source, so that the process resolves it. The process prints the error
// of the constructor, or null.
function buildIn(
  folder: string,
  { enter, root }: { readonly enter: string; readonly root: string },
): NodeCommand {
  return new NodeCommand(
    `
    import { realpathSync, renameSync, rmdirSync } from 'node:fs';
    import { writeFile } from 'node:fs/promises';
    import { join, resolve } from 'node:path';
    import { Pipeline } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const folder = ${JSON.stringify(folder)};
    process.chdir(folder);
    ${enter}
    let pipeline;
    let refused = null;
    try {
      const root = ${root};
      pipeline = new Pipeline({
        root,
        lock: 'incremental.lock.json',
        stages: [{
          name: 'a',
          trigger: 'automatic',
          removalPolicy: 'delete',
          inputs: [],
          outputs: ['x.txt'],
          definition: null,
          code: [new URL(${JSON.stringify(pathToFileURL(join(folder, 'code.ts')).href)})],
          run: () => writeFile(join(root, 'x.txt'), 'x'),
        }],
      });
    } catch (error) {
      refused = { name: error.name, shown: error.shown, code: error.code };
    }
    if (pipeline !== undefined) await Array.fromAsync(pipeline.run());
    process.stdout.write(JSON.stringify(refused));
  `,
    { name: 'build', env: process.env, clock: globalThis },
  );
}

// The names in a folder, each as its bytes.
async function namesIn(folder: string): Promise<string[]> {
  const names = await readdir(folder, { encoding: 'buffer' });
  return names.map((name) => name.toHex()).sort();
}

// In each of these tests, 'work' is a link to the folder whose name is not UTF-8.
void test.each(
  [
    { working: 'work', root: `'.'` },
    { working: 'work', root: `'out'` },
    { working: 'work', root: `'./out'` },
    { working: 'work', root: `resolve('.')` },
    { working: 'work', root: `resolve('out')` },
    { working: 'work/sub', root: `'.'` },
    { working: 'work/sub', root: `'out'` },
    { working: 'work/sub', root: `'..'` },
    { working: 'work/sub', root: `resolve('..')` },
    { working: 'work/sub', root: `'../plain'` },
    { working: 'work/inner', root: `'.'` },
    { working: 'work/inner', root: `'..'` },
  ],
  ({ working, root }) =>
    test(
      `the constructor refuses the root ${root} from ${working}, at or under a folder whose name is not UTF-8, and makes no folder with the decoded name`,
      anyBytes,
      async () => {
        // Arrange
        await using parent = await new TemporaryFiles().directory('pipeline-', {
          files: { 'code.ts': '' },
        });
        await mkdir(Buffer.concat([Buffer.from(`${parent.path}/`), latin1]));
        await symlink(latin1, join(parent.path, 'work'));
        await mkdir(join(parent.path, 'work/sub'));
        await mkdir(
          Buffer.concat([Buffer.from(`${parent.path}/work/`), latin1]),
        );
        await symlink(latin1, join(parent.path, 'work/inner'));
        const names = await namesIn(parent.path);

        // Act
        const completed = await buildIn(parent.path, {
          enter: `process.chdir('${working}');`,
          root,
        }).run();

        // Assert
        assert.equal(completed.exitCode, 0, completed.output);
        assert.deepEqual(JSON.parse(completed.stdout), {
          name: 'DiskNameError',
          shown: join(await realpath(parent.path), decoded),
        });
        assert.deepEqual(await namesIn(parent.path), names);
      },
    ),
);

void test.each(
  [
    {
      accepted: 'an absolute root outside a working folder that is not UTF-8',
      enter: `process.chdir('work');`,
      root: `join(folder, 'plain')`,
      written: 'plain/x.txt',
    },
    {
      accepted:
        'an absolute root with a real U+FFFD in its name, outside a working folder that is not UTF-8',
      enter: `process.chdir('work');`,
      root: `join(folder, 'real\ufffd')`,
      written: 'real\ufffd/x.txt',
    },
    {
      accepted:
        'an absolute root with a real U+FFFD in its name, from below a folder that is not UTF-8',
      enter: `process.chdir('work/sub');`,
      root: `join(folder, 'real\ufffd')`,
      written: 'real\ufffd/x.txt',
    },
    {
      accepted:
        'an absolute root beside a working folder that is not UTF-8, whose name starts with the decoded name',
      enter: `process.chdir('work');`,
      root: `join(folder, 'caf\ufffd-plain')`,
      written: 'caf\ufffd-plain/x.txt',
    },
    {
      accepted: 'a relative root that leads out of a folder that is not UTF-8',
      enter: `process.chdir('work/sub');`,
      root: `'../..'`,
      written: 'x.txt',
    },
    {
      accepted:
        'a relative root with a real U+FFFD in its name that leads out of a folder that is not UTF-8',
      enter: `process.chdir('real\ufffd/work');`,
      root: `'..'`,
      written: 'real\ufffd/x.txt',
    },
    {
      accepted:
        'an absolute root with a real U+FFFD in its name, after the working folder was deleted',
      enter: `process.chdir('gone'); rmdirSync(join(folder, 'gone'));`,
      root: `join(folder, 'real\ufffd')`,
      written: 'real\ufffd/x.txt',
    },
    {
      accepted:
        'an absolute root beside a folder that is not UTF-8, whose name starts with the decoded name, after the working folder below that folder was deleted',
      enter: `process.chdir('work/sub'); process.cwd(); rmdirSync(join(folder, 'work/sub'));`,
      root: `join(folder, 'caf\ufffd-plain')`,
      written: 'caf\ufffd-plain/x.txt',
    },
    {
      accepted:
        'a relative root beside a working folder that is not UTF-8, whose name starts with the decoded name, in a folder with a real U+FFFD in its name',
      enter: `process.chdir('real\ufffd/work');`,
      root: `'../caf\ufffd-plain'`,
      written: 'real\ufffd/caf\ufffd-plain/x.txt',
    },
    {
      accepted: 'a relative root in a working folder with a UTF-8 name',
      enter: '',
      root: `'./plain'`,
      written: 'plain/x.txt',
    },
    {
      accepted:
        'a relative root in a working folder with a real U+FFFD in its name',
      enter: `process.chdir('real\ufffd');`,
      root: `'.'`,
      written: 'real\ufffd/x.txt',
    },
  ],
  ({ accepted, enter, root, written }) =>
    test(`the constructor accepts ${accepted}`, anyBytes, async () => {
      // Arrange
      await using parent = await new TemporaryFiles().directory('pipeline-', {
        files: { 'code.ts': '' },
      });
      await mkdir(Buffer.concat([Buffer.from(`${parent.path}/`), latin1]));
      await symlink(latin1, join(parent.path, 'work'));
      await mkdir(join(parent.path, 'work/sub'));
      await mkdir(join(parent.path, 'plain'));
      await mkdir(join(parent.path, 'caf\ufffd-plain'));
      const real = join(parent.path, 'real\ufffd');
      await mkdir(real);
      await mkdir(Buffer.concat([Buffer.from(`${real}/`), latin1]));
      await symlink(latin1, join(real, 'work'));
      await mkdir(join(real, 'caf\ufffd-plain'));
      await mkdir(join(parent.path, 'gone'));

      // Act
      const completed = await buildIn(parent.path, { enter, root }).run();

      // Assert
      assert.equal(completed.exitCode, 0, completed.output);
      assert.equal(JSON.parse(completed.stdout), null);
      assert.equal(await readFile(join(parent.path, written), 'utf8'), 'x');
      const names = await namesIn(parent.path);
      assert.ok(!names.includes(Buffer.from(decoded).toHex()));
    }),
);

void test.each([{ root: `'.'` }, { root: `'..'` }], ({ root }) =>
  test(
    `the constructor fails with the ENOENT of the system for the root ${root}, when the working folder was deleted below a folder that is not UTF-8 and Node still has its path`,
    anyBytes,
    async () => {
      // Arrange
      await using parent = await new TemporaryFiles().directory('pipeline-', {
        files: { 'code.ts': '' },
      });
      await mkdir(Buffer.concat([Buffer.from(`${parent.path}/`), latin1]));
      await symlink(latin1, join(parent.path, 'work'));
      await mkdir(join(parent.path, 'work/sub'));

      // Act
      const completed = await buildIn(parent.path, {
        enter: `process.chdir('work/sub'); process.cwd(); rmdirSync(join(folder, 'work/sub'));`,
        root,
      }).run();

      // Assert
      assert.equal(completed.exitCode, 0, completed.output);
      assert.deepEqual(JSON.parse(completed.stdout), {
        name: 'Error',
        code: 'ENOENT',
      });
    },
  ),
);

void test.each([{ root: `'.'` }, { root: `'..'` }], ({ root }) =>
  test(
    `the constructor refuses the root ${root}, when a folder on the working path that is not UTF-8 got a UTF-8 name and Node still has the old path`,
    anyBytes,
    async () => {
      // Arrange
      await using parent = await new TemporaryFiles().directory('pipeline-', {
        files: { 'code.ts': '' },
      });
      await mkdir(Buffer.concat([Buffer.from(`${parent.path}/`), latin1]));
      await symlink(latin1, join(parent.path, 'work'));
      await mkdir(join(parent.path, 'work/sub'));

      // Act
      const completed = await buildIn(parent.path, {
        enter: `process.chdir('work/sub'); process.cwd(); renameSync(realpathSync.native('..', { encoding: 'buffer' }), join(folder, 'good'));`,
        root,
      }).run();

      // Assert
      assert.equal(completed.exitCode, 0, completed.output);
      assert.deepEqual(JSON.parse(completed.stdout), {
        name: 'DiskNameError',
        shown: join(await realpath(parent.path), decoded, 'sub'),
      });
      const names = await namesIn(parent.path);
      assert.ok(!names.includes(Buffer.from(decoded).toHex()));
    },
  ),
);
