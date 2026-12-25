import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

const main = fileURLToPath(new URL('main.ts', import.meta.url));

interface Project {
  readonly name: string;
  readonly alone?: boolean;
  readonly command?: string;
  /** The ids of the tasks other than async:build that its test needs. */
  readonly needs?: readonly string[];
}

// The shape that `nx affected -t test --graph=stdout` prints, with a build
// task that each test task needs, as Nx adds one for each dependency, and the
// tasks that a project's test needs besides.
function taskGraph(projects: readonly Project[]) {
  const command = 'node --test --no-warnings {args}';
  const needed = [
    'async:build',
    ...projects.flatMap(({ needs = [] }) => needs),
  ];
  return {
    graph: {
      nodes: Object.fromEntries(
        projects.map((project) => [
          project.name,
          {
            data: {
              root: `packages/${project.name}`,
              targets: {
                test: { options: { command: project.command ?? command } },
              },
            },
          },
        ]),
      ),
    },
    tasks: {
      tasks: Object.fromEntries<{
        target: { project: string; target: string };
        parallelism: boolean;
      }>([
        ...projects.map(
          (project) =>
            [
              `${project.name}:test`,
              {
                target: { project: project.name, target: 'test' },
                parallelism: !(project.alone ?? false),
              },
            ] as const,
        ),
        ...needed.map((id) => {
          const [project = '', target = ''] = id.split(':');
          return [
            id,
            { target: { project, target }, parallelism: true },
          ] as const;
        }),
      ]),
      dependencies: Object.fromEntries<readonly { id: string }[]>([
        ...projects.map(
          ({ name, needs = [] }) =>
            [
              `${name}:test`,
              ['async:build', ...needs].map((id) => ({ id })),
            ] as const,
        ),
        ...needed.map((id) => [id, []] as const),
      ]),
    },
  };
}

// A task that a machine of a run ran, in minutes: `work` is the wall time of
// its test files, added up, half of it in each of src/a.test.ts and
// src/b.test.ts unless `files` gives the wall time of each by its path, `cpu`
// their CPU time, added up, as much as their wall time unless given, and
// `wall` the time of the task; `at` orders the runs.
// A task of another `target`, such as a build, has only its event.
interface Ran {
  readonly project: string;
  readonly target?: string;
  readonly work: number;
  readonly cpu?: number;
  readonly files?: Readonly<Record<string, number>>;
  readonly wall?: number;
  readonly at?: number;
  readonly status?: string;
}

// The test-cpu.jsonl of the runner of @zukhruf/nx/test.
function cpuLines({
  work,
  cpu,
  files = { 'src/a.test.ts': work / 2, 'src/b.test.ts': work / 2 },
}: Ran) {
  const entries = Object.entries(files);
  return entries
    .map(
      ([file, wall]) =>
        `${JSON.stringify({ file, cpu: (cpu === undefined ? wall : cpu / entries.length) * 60, wall: wall * 60 })}\n`,
    )
    .join('');
}

// The files of the runs as gh run download lays out their artifacts: the Nx
// profile `<run>/<artifact>/.nx/nx-profile.json`, and the test-cpu.jsonl
// `<run>/<artifact>/packages/<project>/test-cpu.jsonl` of each test task, which
// Nx also restores from the cache.
function artifacts(
  runs: Record<string, Record<string, readonly Ran[]>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(runs).flatMap(([run, machines]) =>
      Object.entries(machines).flatMap(
        ([artifact, tasks]): [string, string][] => [
          [
            `${run}/${artifact}/.nx/nx-profile.json`,
            JSON.stringify(
              tasks.map(
                ({
                  project,
                  target = 'test',
                  work,
                  wall = work,
                  at = 0,
                  status = 'success',
                }) => ({
                  name: `${project}:${target}`,
                  ph: 'X',
                  ts: 1_795_000_000_000_000 + at * 3_600_000_000,
                  dur: wall * 60_000_000,
                  pid: 1,
                  tid: 0,
                  args: { target: { project, target }, status },
                }),
              ),
            ),
          ],
          ...tasks
            .filter(({ target = 'test' }) => target === 'test')
            .map((task): [string, string] => [
              `${run}/${artifact}/packages/${task.project}/test-cpu.jsonl`,
              cpuLines(task),
            ]),
        ],
      ),
    ),
  );
}

async function run(
  graph: ReturnType<typeof taskGraph>,
  folder: string,
  {
    minutes = 5,
    machines = 8,
    cpus = 1,
    cache = 'used',
    workspace,
    program = main,
  }: {
    minutes?: number;
    machines?: number;
    cpus?: number;
    cache?: string;
    /** The folder that it runs in: the workspace root of the task graph. */
    workspace?: string;
    program?: string;
  } = {},
) {
  const { exitCode, stdout, stderr } = await new Command(
    process.execPath,
    [
      '--no-warnings',
      program,
      '--profiles',
      folder,
      '--target-minutes',
      String(minutes),
      '--max-machines',
      String(machines),
      '--cpus',
      String(cpus),
    ],
    {
      env: {
        ...process.env,
        NX_SKIP_NX_CACHE: cache === 'skipped' ? 'true' : 'false',
      },
      clock: globalThis,
      ...(workspace === undefined ? {} : { cwd: workspace }),
    },
  ).run({ input: JSON.stringify(graph) });
  assert.equal(exitCode, 0, stderr);
  const output = Object.fromEntries(
    stdout
      .trim()
      .split('\n')
      .map((line) => [
        line.slice(0, line.indexOf('=')),
        line.slice(line.indexOf('=') + 1),
      ]),
  );
  const matrix: unknown = JSON.parse(output['matrix'] ?? '');
  if (typeof matrix !== 'object' || matrix === null || !('include' in matrix))
    throw new Error(`the matrix has no include: ${stdout}`);
  return {
    plan: { machines: Number(output['machines']), include: matrix.include },
    stderr,
  };
}

async function split(...args: Parameters<typeof run>) {
  return (await run(...args)).plan;
}

// A test command of @zukhruf/nx/test that selects its files by a glob.
const selecting =
  'node --test --no-warnings --selection="src/**/*.test.ts" {args}';

// A checkout of the workspace with the files, empty, at their paths.
function checkout(files: readonly string[]) {
  return new TemporaryFiles().directory('test-split-checkout-', {
    files: Object.fromEntries(files.map((file) => [file, ''])),
  });
}

// The test commands that @zukhruf/nx/test infers (packages/nx/src/test/
// plugin.ts): in zukhruf, the runner's source with the source condition; in a
// repo that installs @zukhruf/nx, the runner of its build.
const reporters =
  '--test-timeout=300000 --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results.xml --selection="src/**/*.test.ts" {args}';
const cut = [
  { machine: 1, projects: 'nx', files: 'src/a.test.ts' },
  { machine: 2, projects: 'nx', files: 'src/b.test.ts' },
  { machine: 3, projects: 'async', files: '' },
];
const whole = [
  { machine: 1, projects: 'nx', files: '' },
  { machine: 2, projects: 'async', files: '' },
];

void test.each(
  [
    {
      runs: 'node --test',
      command: 'node --test --no-warnings {args}',
      include: whole,
    },
    {
      runs: "the runner of @zukhruf/nx's source, after a flag of Node",
      command: `node --conditions=@zukhruf/source "../nx/src/test/scripts/run.ts" --test --no-warnings --failed-first="../../node_modules/.cache/@zukhruf/nx/test/packages/nx/failed-first.json" ${reporters}`,
      include: cut,
    },
    {
      runs: "the runner of @zukhruf/nx's build",
      command: `node "../../node_modules/@zukhruf/nx/dist/test/scripts/run.js" --test --no-warnings --failed-first="../../node_modules/.cache/@zukhruf/nx/test/packages/nx/failed-first.json" ${reporters}`,
      include: cut,
    },
    { runs: 'vitest', command: 'vitest run', include: whole },
    {
      runs: 'a script of its own that takes --test',
      command: 'node "scripts/seed.ts" --test {args}',
      include: whole,
    },
  ],
  (row) =>
    test(`a task longer than the target whose command runs ${row.runs} is ${row.include === cut ? 'cut by its files, one piece on each machine' : 'kept whole'}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('test-split-', {
        files: artifacts({
          '101': {
            'test-1': [
              { project: 'nx', work: 8 },
              { project: 'async', work: 1 },
            ],
          },
        }),
      });
      await using workspace = await checkout([
        'packages/nx/src/a.test.ts',
        'packages/nx/src/b.test.ts',
      ]);

      // Act
      const plan = await split(
        taskGraph([{ name: 'nx', command: row.command }, { name: 'async' }]),
        folder.path,
        { workspace: workspace.path },
      );

      // Assert
      assert.deepStrictEqual(plan, {
        machines: row.include.length,
        include: row.include,
      });
    }),
);

test('the plan takes the fewest machines that keep each within the target, and runs every task once', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'a', work: 4 },
          { project: 'b', work: 3 },
          { project: 'c', work: 2 },
          { project: 'd', work: 1 },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }]),
    folder.path,
  );

  // Assert
  assert.deepStrictEqual(plan, {
    machines: 2,
    include: [
      { machine: 1, projects: 'a,d', files: '' },
      { machine: 2, projects: 'b,c', files: '' },
    ],
  });
});

test('a machine of many tasks takes their work over its CPUs, not their wall time', async () => {
  // Arrange: eight tasks of 3 minutes of work each, which took 1 minute of
  // wall time beside each other. Their work over 4 CPUs is 6 minutes, over
  // the target of 5; their wall time over 4 would be 2.
  const projects = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': projects.map((project) => ({ project, work: 3, wall: 1 })),
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph(projects.map((name) => ({ name }))),
    folder.path,
    { cpus: 4 },
  );

  // Assert
  assert.deepStrictEqual(plan, {
    machines: 2,
    include: [
      { machine: 1, projects: 'p1,p3,p5,p7', files: '' },
      { machine: 2, projects: 'p2,p4,p6,p8', files: '' },
    ],
  });
});

void test.each(
  [
    {
      work: 14,
      include: [{ machine: 1, projects: 'nx,async', files: '' }],
    },
    {
      work: 18,
      include: [
        { machine: 1, projects: 'nx', files: 'src/a.test.ts' },
        { machine: 2, projects: 'nx', files: 'src/b.test.ts' },
        { machine: 3, projects: 'async', files: '' },
      ],
    },
  ],
  (row) =>
    test(`a task of ${row.work} minutes of work takes no less than its work over 3 of 4 CPUs, as one node --test starts its files`, async () => {
      // Arrange: 14 / 3 is within the target of 5, 18 / 3 is over it, though
      // (18 + 1) / 4 would fit.
      await using folder = await new TemporaryFiles().directory('test-split-', {
        files: artifacts({
          '101': {
            'test-1': [
              { project: 'nx', work: row.work },
              { project: 'async', work: 1 },
            ],
          },
        }),
      });
      await using workspace = await checkout([
        'packages/nx/src/a.test.ts',
        'packages/nx/src/b.test.ts',
      ]);

      // Act
      const plan = await split(
        taskGraph([{ name: 'nx', command: selecting }, { name: 'async' }]),
        folder.path,
        { cpus: 4, workspace: workspace.path },
      );

      // Assert
      assert.deepStrictEqual(plan.include, row.include);
    }),
);

test('a task that Nx runs alone adds its own time to its machine', async () => {
  // Arrange: on 4 CPUs, 7.5 / 3 + 12 / 4 is over 5 minutes; beside the
  // others, 19.5 / 4 would fit.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'testing', work: 7.5 },
          { project: 'a', work: 3 },
          { project: 'b', work: 3 },
          { project: 'c', work: 3 },
          { project: 'd', work: 3 },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([
      { name: 'testing', alone: true },
      { name: 'a' },
      { name: 'b' },
      { name: 'c' },
      { name: 'd' },
    ]),
    folder.path,
    { cpus: 4 },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'testing', files: '' },
    { machine: 2, projects: 'a,b,c,d', files: '' },
  ]);
});

test('the newest run with the reports of a task gives its work, the reports of its machines add up, a result from the cache counts and a failure does not', async () => {
  // Arrange: in the newest run nx failed after 30 minutes. Before it, its two
  // pieces of 4 minutes came from the local and the remote cache, and before
  // that it ran whole in 2 minutes. 8 minutes take two pieces; 30 would take
  // four, and 2 would take one machine.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '103': {
        'test-1': [
          {
            project: 'nx',
            work: 30,
            at: 3,
            status: 'failure',
            files: {
              'src/a.test.ts': 7.5,
              'src/b.test.ts': 7.5,
              'src/c.test.ts': 7.5,
              'src/d.test.ts': 7.5,
            },
          },
        ],
      },
      '102': {
        'test-1': [
          {
            project: 'nx',
            work: 4,
            at: 2,
            status: 'local-cache',
            files: { 'src/a.test.ts': 2, 'src/b.test.ts': 2 },
          },
        ],
        'test-2': [
          {
            project: 'nx',
            work: 4,
            at: 2,
            status: 'remote-cache',
            files: { 'src/c.test.ts': 2, 'src/d.test.ts': 2 },
          },
        ],
      },
      '101': {
        'test-1': [
          {
            project: 'nx',
            work: 2,
            at: 1,
            files: {
              'src/a.test.ts': 0.5,
              'src/b.test.ts': 0.5,
              'src/c.test.ts': 0.5,
              'src/d.test.ts': 0.5,
            },
          },
        ],
      },
    }),
  });
  await using workspace = await checkout(
    ['a', 'b', 'c', 'd'].map((name) => `packages/nx/src/${name}.test.ts`),
  );

  // Act
  const plan = await split(
    taskGraph([{ name: 'nx', command: selecting }]),
    folder.path,
    { workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', files: 'src/a.test.ts src/c.test.ts' },
    { machine: 2, projects: 'nx', files: 'src/b.test.ts src/d.test.ts' },
  ]);
});

test('a test file that the newest run of its project did not measure takes its time from the newest run that measured it', async () => {
  // Arrange: the machine that ran c and d in the newest run left no reports,
  // so they take 4 minutes each from the run before it. With a and b at 1
  // minute they take two pieces of 5. As the average file, 1 minute, all four
  // would fit one machine; with a and b from the older run too, they would
  // take four.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '102': {
        'test-1': [
          {
            project: 'nx',
            work: 2,
            at: 2,
            files: { 'src/a.test.ts': 1, 'src/b.test.ts': 1 },
          },
        ],
      },
      '101': {
        'test-1': [
          {
            project: 'nx',
            work: 16,
            at: 1,
            files: {
              'src/a.test.ts': 4,
              'src/b.test.ts': 4,
              'src/c.test.ts': 4,
              'src/d.test.ts': 4,
            },
          },
        ],
      },
    }),
  });
  await using workspace = await checkout(
    ['a', 'b', 'c', 'd'].map((name) => `packages/nx/src/${name}.test.ts`),
  );

  // Act
  const plan = await split(
    taskGraph([{ name: 'nx', command: selecting }]),
    folder.path,
    { workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', files: 'src/a.test.ts src/c.test.ts' },
    { machine: 2, projects: 'nx', files: 'src/b.test.ts src/d.test.ts' },
  ]);
});

test('a test file with no measure takes the average time of every measured file, those of other projects too', async () => {
  // Arrange: new counts as 3 minutes, the average of 2, 2 and 5, so nx takes
  // 7, two pieces within 6. As 2, the average of nx's own files, nx would take
  // 6 and stay whole.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'nx', work: 4 },
          { project: 'async', work: 5, files: { 'src/c.test.ts': 5 } },
        ],
      },
    }),
  });
  await using workspace = await checkout(
    ['a', 'b', 'new'].map((name) => `packages/nx/src/${name}.test.ts`),
  );

  // Act
  const plan = await split(
    taskGraph([{ name: 'nx', command: selecting }, { name: 'async' }]),
    folder.path,
    { minutes: 6, workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', files: 'src/new.test.ts' },
    { machine: 2, projects: 'nx', files: 'src/a.test.ts src/b.test.ts' },
    { machine: 3, projects: 'async', files: '' },
  ]);
});

test('a project that no run measured takes the average time for each of its files', async () => {
  // Arrange: new has one file, which counts as 4 minutes, the average of 6 and
  // 2, so it comes before b; as 0 it would come after b, and as 6 or 7 it
  // would need a third machine.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'a', work: 6, files: { 'src/a.test.ts': 6 } },
          { project: 'b', work: 2, files: { 'src/a.test.ts': 2 } },
        ],
      },
    }),
  });
  await using workspace = await checkout(['packages/new/src/a.test.ts']);

  // Act
  const plan = await split(
    taskGraph([
      { name: 'a' },
      { name: 'b' },
      { name: 'new', command: selecting },
    ]),
    folder.path,
    { minutes: 7, workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a', files: '' },
    { machine: 2, projects: 'new,b', files: '' },
  ]);
});

test('a project that cannot be cut and that no run measured takes the target', async () => {
  // Arrange: new takes 5 minutes, so a needs another machine; as the average
  // file, 1 minute, both would fit one.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({ '101': { 'test-1': [{ project: 'a', work: 2 }] } }),
  });

  // Act
  const plan = await split(
    taskGraph([{ name: 'a' }, { name: 'new', command: 'vitest run' }]),
    folder.path,
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'new', files: '' },
    { machine: 2, projects: 'a', files: '' },
  ]);
});

void test.each(
  [
    {
      suite: 'a suite of 10 files and one of 2',
      cap: 4,
      files: { nx: 'abcdefghij', async: 'ab' },
      include: [
        {
          machine: 1,
          projects: 'nx',
          files: 'src/a.test.ts src/d.test.ts src/g.test.ts src/j.test.ts',
        },
        {
          machine: 2,
          projects: 'nx',
          files: 'src/b.test.ts src/e.test.ts src/h.test.ts',
        },
        {
          machine: 3,
          projects: 'nx',
          files: 'src/c.test.ts src/f.test.ts src/i.test.ts',
        },
        { machine: 4, projects: 'async', files: '' },
      ],
    },
    {
      // Three machines would also run at most 2 files each.
      suite: 'a suite of 5 files',
      cap: 4,
      files: { nx: 'abcde' },
      include: [
        { machine: 1, projects: 'nx', files: 'src/a.test.ts src/e.test.ts' },
        { machine: 2, projects: 'nx', files: 'src/b.test.ts' },
        { machine: 3, projects: 'nx', files: 'src/c.test.ts' },
        { machine: 4, projects: 'nx', files: 'src/d.test.ts' },
      ],
    },
    {
      // Weighed by the CPUs, which several projects use better than one, nx
      // would be cut in two and the five others would share one machine.
      suite: 'a suite of 4 files and five of 1',
      cap: 3,
      files: { nx: 'abcd', p1: 'a', p2: 'a', p3: 'a', p4: 'a', p5: 'a' },
      include: [
        { machine: 1, projects: 'nx', files: '' },
        { machine: 2, projects: 'p1,p3,p5', files: '' },
        { machine: 3, projects: 'p2,p4', files: '' },
      ],
    },
  ],
  (row) =>
    test(`with no measured file, ${row.suite} is dealt evenly by count over the ${row.cap} machines of the cap`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('test-split-');
      await using workspace = await checkout(
        Object.entries(row.files).flatMap(([project, names]) =>
          Array.from(
            names,
            (name) => `packages/${project}/src/${name}.test.ts`,
          ),
        ),
      );

      // Act
      const plan = await split(
        taskGraph(
          Object.keys(row.files).map((name) => ({ name, command: selecting })),
        ),
        folder.path,
        { machines: row.cap, cpus: 4, workspace: workspace.path },
      );

      // Assert
      assert.deepStrictEqual(plan, { machines: row.cap, include: row.include });
    }),
);

test('with no earlier run, each task takes the target on a machine of its own, and the plan takes every machine it may', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('test-split-');

  // Act
  const plan = await split(
    taskGraph(['a', 'b', 'c', 'd', 'e'].map((name) => ({ name }))),
    join(folder.path, 'no-runs'),
    { machines: 3, cpus: 4 },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a,d', files: '' },
    { machine: 2, projects: 'b,e', files: '' },
    { machine: 3, projects: 'c', files: '' },
  ]);
});

test('when the pieces would need more machines than allowed, each piece is larger', async () => {
  // Arrange: at 5 minutes nx needs four pieces; with three machines and one
  // for async, it gets two.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          {
            project: 'nx',
            work: 20,
            files: {
              'src/a.test.ts': 5,
              'src/b.test.ts': 5,
              'src/c.test.ts': 5,
              'src/d.test.ts': 5,
            },
          },
          { project: 'async', work: 1 },
        ],
      },
    }),
  });
  await using workspace = await checkout(
    ['a', 'b', 'c', 'd'].map((name) => `packages/nx/src/${name}.test.ts`),
  );

  // Act
  const plan = await split(
    taskGraph([{ name: 'nx', command: selecting }, { name: 'async' }]),
    folder.path,
    { machines: 3, workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', files: 'src/a.test.ts src/c.test.ts' },
    { machine: 2, projects: 'nx', files: 'src/b.test.ts src/d.test.ts' },
    { machine: 3, projects: 'async', files: '' },
  ]);
});

test('with no affected test task there is no machine', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('test-split-');

  // Act
  const plan = await split(taskGraph([]), folder.path);

  // Assert
  assert.deepStrictEqual(plan, { machines: 0, include: [] });
});

test('when no plan within the cap meets the target, the plan whose longest machine is shortest wins', async () => {
  // Arrange: on 4 CPUs nx's floor is 45 / 3 = 15 minutes, and a and b, which
  // vitest runs, take 4 each alone and 24 / 4 = 6 together. Within 4
  // machines, nx in three pieces of 5 leaves one machine for a and b at 6;
  // nx in two pieces of 7.5 leaves one for each. Nothing fits 5.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          {
            project: 'nx',
            work: 45,
            files: {
              'src/a.test.ts': 7.5,
              'src/b.test.ts': 7.5,
              'src/c.test.ts': 7.5,
              'src/d.test.ts': 7.5,
              'src/e.test.ts': 7.5,
              'src/f.test.ts': 7.5,
            },
          },
          { project: 'a', work: 12 },
          { project: 'b', work: 12 },
        ],
      },
    }),
  });
  await using workspace = await checkout(
    ['a', 'b', 'c', 'd', 'e', 'f'].map(
      (name) => `packages/nx/src/${name}.test.ts`,
    ),
  );

  // Act
  const plan = await split(
    taskGraph([
      { name: 'nx', command: selecting },
      { name: 'a', command: 'vitest run' },
      { name: 'b', command: 'vitest run' },
    ]),
    folder.path,
    { machines: 4, cpus: 4, workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', files: 'src/a.test.ts src/d.test.ts' },
    { machine: 2, projects: 'nx', files: 'src/b.test.ts src/e.test.ts' },
    { machine: 3, projects: 'nx', files: 'src/c.test.ts src/f.test.ts' },
    { machine: 4, projects: 'a,b', files: '' },
  ]);
});

test('a machine takes the CPU of its tasks over its CPUs when that is longer than their work, as their tests start processes of their own', async () => {
  // Arrange: four tasks of 1 minute of work and 8 minutes of CPU each. On 4
  // CPUs their work fits one machine in 1 minute; their CPU takes 32 / 4 = 8,
  // over the target of 5, and 16 / 4 = 4 on each of two.
  const projects = ['a', 'b', 'c', 'd'];
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': projects.map((project) => ({ project, work: 1, cpu: 8 })),
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph(projects.map((name) => ({ name }))),
    folder.path,
    { cpus: 4 },
  );

  // Assert
  assert.deepStrictEqual(plan, {
    machines: 2,
    include: [
      { machine: 1, projects: 'a,c', files: '' },
      { machine: 2, projects: 'b,d', files: '' },
    ],
  });
});

test('a line of test-cpu.jsonl with no wall time is no measure', async () => {
  // Arrange: a's one file has only 20 minutes of CPU, so it counts as b's, 2
  // minutes, and both fit one machine of 5; its CPU would take a machine more.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: {
      ...artifacts({
        '101': {
          'test-1': [
            { project: 'a', work: 2 },
            { project: 'b', work: 2, files: { 'src/a.test.ts': 2 } },
          ],
        },
      }),
      '101/test-1/packages/a/test-cpu.jsonl': `${JSON.stringify({ file: 'src/a.test.ts', cpu: 1200 })}\n`,
    },
  });
  await using workspace = await checkout(['packages/a/src/a.test.ts']);

  // Act
  const plan = await split(
    taskGraph([{ name: 'a', command: selecting }, { name: 'b' }]),
    folder.path,
    { workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a,b', files: '' },
  ]);
});

test('the CPU lines of a task from the cache count, and those of a task that failed do not', async () => {
  // Arrange: on 4 CPUs, the 30 minutes of CPU that the cache restored take
  // 7.5, two pieces of 5 or less; the 100 of the failure would take four, and
  // the work alone one machine.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '102': {
        'test-1': [
          {
            project: 'nx',
            work: 1,
            cpu: 100,
            at: 2,
            status: 'failure',
            files: {
              'src/a.test.ts': 0.25,
              'src/b.test.ts': 0.25,
              'src/c.test.ts': 0.25,
              'src/d.test.ts': 0.25,
            },
          },
        ],
      },
      '101': {
        'test-1': [
          {
            project: 'nx',
            work: 1,
            cpu: 30,
            at: 1,
            status: 'remote-cache',
            files: {
              'src/a.test.ts': 0.25,
              'src/b.test.ts': 0.25,
              'src/c.test.ts': 0.25,
              'src/d.test.ts': 0.25,
            },
          },
        ],
      },
    }),
  });
  await using workspace = await checkout(
    ['a', 'b', 'c', 'd'].map((name) => `packages/nx/src/${name}.test.ts`),
  );

  // Act
  const plan = await split(
    taskGraph([{ name: 'nx', command: selecting }]),
    folder.path,
    {
      cpus: 4,
      workspace: workspace.path,
    },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', files: 'src/a.test.ts src/c.test.ts' },
    { machine: 2, projects: 'nx', files: 'src/b.test.ts src/d.test.ts' },
  ]);
});

void test.each(
  [
    {
      cache: 'skipped',
      include: [
        { machine: 1, projects: 'a', files: '' },
        { machine: 2, projects: 'b', files: '' },
      ],
    },
    {
      cache: 'used',
      include: [{ machine: 1, projects: 'a,b', files: '' }],
    },
  ],
  (row) =>
    test(`with the cache ${row.cache}, a machine ${row.cache === 'skipped' ? 'takes the time of the native build that its tests need' : 'takes no time for the builds, which the cache restores'}`, async () => {
      // Arrange: a's tests of 3 minutes need a native build that ran in 5;
      // b's take 1. With the build, a and b take 9 minutes together, over the
      // target of 5, and a takes 8 on a machine of its own; without it, they
      // take 4 together.
      await using folder = await new TemporaryFiles().directory('test-split-', {
        files: artifacts({
          '101': {
            'test-1': [
              { project: 'sqlite-open', target: 'native', work: 5 },
              { project: 'a', work: 3 },
              { project: 'b', work: 1 },
            ],
          },
        }),
      });

      // Act
      const plan = await split(
        taskGraph([
          {
            name: 'a',
            command: 'vitest run',
            needs: ['sqlite-open:native'],
          },
          { name: 'b' },
        ]),
        folder.path,
        { cache: row.cache },
      );

      // Assert
      assert.deepStrictEqual(plan.include, row.include);
    }),
);

test('with the cache skipped, a build that two tasks of a machine need counts once', async () => {
  // Arrange: a and b take 1 minute each and need the same build of 2. Once,
  // they take 4 minutes together; twice, 6, over the target of 5.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'sqlite-open', target: 'native', work: 2 },
          { project: 'a', work: 1 },
          { project: 'b', work: 1 },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([
      { name: 'a', needs: ['sqlite-open:native'] },
      { name: 'b', needs: ['sqlite-open:native'] },
    ]),
    folder.path,
    { cache: 'skipped' },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a,b', files: '' },
  ]);
});

test('with the cache skipped, a build takes the time of the newest run that ran it, past a newer run that restored it from the cache', async () => {
  // Arrange: the newest run restored the build of a's tests from the remote
  // cache, the one before ran it in 5 minutes and the oldest in 1. At 5, a
  // and b take 9 minutes together, over the target of 5, and a takes 8 on a
  // machine of its own; at 1 or as nothing, they would fit one machine.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '103': {
        'test-1': [
          {
            project: 'sqlite-open',
            target: 'native',
            work: 0.01,
            at: 3,
            status: 'remote-cache',
          },
          { project: 'a', work: 3, at: 3 },
          { project: 'b', work: 1, at: 3 },
        ],
      },
      '102': {
        'test-1': [
          { project: 'sqlite-open', target: 'native', work: 5, at: 2 },
        ],
      },
      '101': {
        'test-1': [
          { project: 'sqlite-open', target: 'native', work: 1, at: 1 },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([
      { name: 'a', command: 'vitest run', needs: ['sqlite-open:native'] },
      { name: 'b' },
    ]),
    folder.path,
    { cache: 'skipped' },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a', files: '' },
    { machine: 2, projects: 'b', files: '' },
  ]);
});

test('with the cache skipped, a build that every run restored from the cache counts nothing', async () => {
  // Arrange: both runs restored the build of a's tests, whose restore took 5
  // minutes. As nothing, a and b take 4 minutes together; at 5, 9.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '102': {
        'test-1': [
          {
            project: 'sqlite-open',
            target: 'native',
            work: 5,
            at: 2,
            status: 'remote-cache',
          },
          { project: 'a', work: 3, at: 2 },
          { project: 'b', work: 1, at: 2 },
        ],
      },
      '101': {
        'test-1': [
          {
            project: 'sqlite-open',
            target: 'native',
            work: 5,
            at: 1,
            status: 'local-cache',
          },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([
      { name: 'a', command: 'vitest run', needs: ['sqlite-open:native'] },
      { name: 'b' },
    ]),
    folder.path,
    { cache: 'skipped' },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a,b', files: '' },
  ]);
});

test('with the cache skipped, a build takes its own time however many CPUs the machine has, as the tests that need it wait for it', async () => {
  // Arrange: on 4 CPUs, a's build of 6 minutes over 4 CPUs would take 1.5,
  // and a and b would fit one machine of 5; the tests that wait for it make
  // a take more than 6 on any machine, so b takes a machine of its own.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'sqlite-open', target: 'native', work: 6 },
          { project: 'a', work: 1 },
          { project: 'b', work: 1 },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([
      { name: 'a', command: 'vitest run', needs: ['sqlite-open:native'] },
      { name: 'b' },
    ]),
    folder.path,
    { cpus: 4, cache: 'skipped' },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a', files: '' },
    { machine: 2, projects: 'b', files: '' },
  ]);
});

test('a task split by the wall time of its files gets pieces of balanced time, and the matrix carries the files of each piece', async () => {
  // Arrange: nx's files take 7, 5, 4, 3 and 1 minutes, 20 in all, which take
  // two pieces of 10 within the target of 10. Longest first, a and d take 10
  // and b, c and e take 10.
  const names = ['a', 'b', 'c', 'd', 'e'];
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          {
            project: 'nx',
            work: 20,
            files: {
              'src/a.test.ts': 7,
              'src/b.test.ts': 5,
              'src/c.test.ts': 4,
              'src/d.test.ts': 3,
              'src/e.test.ts': 1,
            },
          },
          { project: 'async', work: 1 },
        ],
      },
    }),
  });
  await using workspace = await checkout(
    names.map((name) => `packages/nx/src/${name}.test.ts`),
  );

  // Act
  const plan = await split(
    taskGraph([{ name: 'nx', command: selecting }, { name: 'async' }]),
    folder.path,
    { minutes: 10, workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    {
      machine: 1,
      projects: 'nx',
      files: 'src/a.test.ts src/d.test.ts',
    },
    {
      machine: 2,
      projects: 'nx',
      files: 'src/b.test.ts src/c.test.ts src/e.test.ts',
    },
    { machine: 3, projects: 'async', files: '' },
  ]);
});

test('the pieces of a task split by its files hold each test file of the checkout once: a file with no measure counts as the average file, and a measured file that is gone is left out', async () => {
  // Arrange: a, b, c and gone took 4 minutes each, so new counts as 4. Their
  // 16 minutes take two pieces of 8. util.ts is no test file, and the glob
  // finds no file under node_modules, as Node's test runner does not.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          {
            project: 'nx',
            work: 16,
            files: {
              'src/a.test.ts': 4,
              'src/b.test.ts': 4,
              'src/c.test.ts': 4,
              'src/gone.test.ts': 4,
            },
          },
        ],
      },
    }),
  });
  await using workspace = await checkout([
    'packages/nx/src/a.test.ts',
    'packages/nx/src/b.test.ts',
    'packages/nx/src/c.test.ts',
    'packages/nx/src/new.test.ts',
    'packages/nx/src/util.ts',
    'packages/nx/src/node_modules/dependency/d.test.ts',
  ]);

  // Act
  const plan = await split(
    taskGraph([{ name: 'nx', command: selecting }]),
    folder.path,
    { minutes: 8, workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    {
      machine: 1,
      projects: 'nx',
      files: 'src/a.test.ts src/c.test.ts',
    },
    {
      machine: 2,
      projects: 'nx',
      files: 'src/b.test.ts src/new.test.ts',
    },
  ]);
});

test('the tests of a machine get what the largest setup of the newest run that has one leaves of the target', async () => {
  // Arrange: a setup of 2 minutes leaves 3 of 5, two of the tasks of 1.5
  // minutes. The other machine's setup leaves 4.5, all three, and the older
  // run's leaves nothing, which would give each task a machine.
  const projects = ['a', 'b', 'c'];
  const ran = (at: number) => ({
    'test-1': projects.map((project) => ({ project, work: 1.5, at })),
  });
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: {
      ...artifacts({ '103': ran(3), '102': ran(2), '101': ran(1) }),
      '102/test-1/machine.json': '{"setup": 30}',
      '102/test-2/machine.json': '{"setup": 120}',
      '101/test-1/machine.json': '{"setup": 600}',
    },
  });

  // Act
  const plan = await split(
    taskGraph(projects.map((name) => ({ name }))),
    folder.path,
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a,c', files: '' },
    { machine: 2, projects: 'b', files: '' },
  ]);
});

test('when the setup leaves nothing of the target, the plan warns and takes the machines that it may', async () => {
  // Arrange: without the setup, both tasks would fit one machine.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: {
      ...artifacts({
        '101': {
          'test-1': [
            { project: 'a', work: 1 },
            { project: 'b', work: 1 },
          ],
        },
      }),
      '101/test-1/machine.json': '{"setup": 300}',
    },
  });

  // Act
  const { plan, stderr } = await run(
    taskGraph([{ name: 'a' }, { name: 'b' }]),
    folder.path,
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a', files: '' },
    { machine: 2, projects: 'b', files: '' },
  ]);
  assert.match(stderr, /^Warning: the setup of a machine takes 5\.0 min/m);
});

void test.each(
  [
    { file: '.nx/nx-profile.json', content: '[{"name":"a:te' },
    { file: '.nx/nx-profile.json', content: '{}' },
    { file: 'packages/a/test-cpu.jsonl', content: '{"file":"src/a.te' },
    { file: 'packages/a/test-cpu.jsonl', content: 'null' },
    { file: 'machine.json', content: '{"set' },
    { file: 'machine.json', content: '{"setup":"1"}' },
  ],
  (row) =>
    test(`a report ${row.file} that holds ${row.content} counts as missing, with one warning that names it`, async () => {
      // Arrange: the newest run gives 1 minute for each task and no setup, one
      // machine of 5. Without any one of its reports, the older run's 4.5
      // minutes or setup of 3.5 make it two.
      const path = `102/test-1/${row.file}`;
      await using folder = await new TemporaryFiles().directory('test-split-', {
        files: {
          ...artifacts({
            '102': {
              'test-1': [
                { project: 'a', work: 1, at: 2 },
                { project: 'b', work: 1, at: 2 },
              ],
            },
            '101': {
              'test-1': [
                { project: 'a', work: 4.5, at: 1 },
                { project: 'b', work: 4.5, at: 1 },
              ],
            },
          }),
          '102/test-1/machine.json': '{"setup": 0}',
          '101/test-1/machine.json': '{"setup": 210}',
          [path]: row.content,
        },
      });

      // Act
      const { plan, stderr } = await run(
        taskGraph([{ name: 'a' }, { name: 'b' }]),
        folder.path,
      );

      // Assert
      assert.deepStrictEqual(plan.include, [
        { machine: 1, projects: 'a', files: '' },
        { machine: 2, projects: 'b', files: '' },
      ]);
      assert.deepStrictEqual(
        stderr.split('\n').filter((line) => line.startsWith('Warning:')),
        [
          `Warning: ${join(folder.path, path)} is not a readable report, so the plan counts it as missing`,
        ],
      );
    }),
);

test('the program runs from a copy of its two files with no node_modules above it', async () => {
  // Arrange
  await using copy = await new TemporaryFiles().directory('test-split-copy-', {
    files: {
      'main.ts': await readFile(main, 'utf8'),
      'plan.ts': await readFile(new URL('plan.ts', import.meta.url), 'utf8'),
    },
  });
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({ '101': { 'test-1': [{ project: 'a', work: 1 }] } }),
  });

  // Act
  const plan = await split(taskGraph([{ name: 'a' }]), folder.path, {
    program: join(copy.path, 'main.ts'),
  });

  // Assert
  assert.deepStrictEqual(plan, {
    machines: 1,
    include: [{ machine: 1, projects: 'a', files: '' }],
  });
});
