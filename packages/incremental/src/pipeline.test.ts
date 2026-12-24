import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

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
