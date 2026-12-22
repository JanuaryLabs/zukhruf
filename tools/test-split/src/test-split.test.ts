import assert from 'node:assert/strict';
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
      tasks: Object.fromEntries([
        ...projects.map((project) => [
          `${project.name}:test`,
          {
            target: { project: project.name, target: 'test' },
            parallelism: !(project.alone ?? false),
          },
        ]),
        ...needed.map((id) => {
          const [project = '', target = ''] = id.split(':');
          return [id, { target: { project, target }, parallelism: true }];
        }),
      ]),
      dependencies: Object.fromEntries([
        ...projects.map(({ name, needs = [] }) => [
          `${name}:test`,
          ['async:build', ...needs].map((id) => ({ id })),
        ]),
        ...needed.map((id) => [id, []]),
      ]),
    },
  };
}

// A test task that a machine of a run ran: `work` is the time of its test
// files, added up, `cpu` the CPU time of their processes, when the runner
// wrote it, `fileWall` the wall time of their processes, which a runner that
// writes `cpu` may write beside it, and `wall` the time of the task, in
// minutes; `at` orders the runs. `files` gives the CPU lines of its test
// files instead of `cpu` and `fileWall`: the wall time of each by its path
// from the project root, in minutes, with as much CPU time.
// A task of another `target`, such as a build, has only its event.
interface Ran {
  readonly project: string;
  readonly target?: string;
  readonly work: number;
  readonly cpu?: number;
  readonly fileWall?: number;
  readonly files?: Readonly<Record<string, number>>;
  readonly wall?: number;
  readonly at?: number;
  readonly status?: string;
}

// A JUnit report of node --test with two test files, as the preload of
// @zukhruf/nx/test nests each file's tests in a suite named by a blank.
function report(minutes: number) {
  const file = (seconds: number) =>
    `\t<testsuite name=" " time="${seconds}" tests="1">\n\t\t<testsuite name="a > b" time="${seconds}" tests="1">\n\t\t\t<testcase name="c" time="${seconds}" classname=" .a > b"/>\n\t\t</testsuite>\n\t</testsuite>`;
  return `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${file(minutes * 20)}\n${file(minutes * 40)}\n\t<!-- tests 2 -->\n</testsuites>\n`;
}

// The test-cpu.jsonl of the runner of @zukhruf/nx/test for two test files,
// with their wall time when `wall` is given.
function cpuLines(minutes: number, wall?: number) {
  const file = (name: string, share: number) =>
    `${JSON.stringify({
      file: `src/${name}.test.ts`,
      cpu: minutes * 60 * share,
      ...(wall === undefined ? {} : { wall: wall * 60 * share }),
    })}\n`;
  return file('a', 0.25) + file('b', 0.75);
}

// The files of the runs as gh run download lays out their artifacts: the Nx
// profile `<run>/<artifact>/.nx/nx-profile.json`, and the report
// `<run>/<artifact>/packages/<project>/test-results.xml` and the CPU lines
// `test-cpu.jsonl` beside it of each task, which Nx also restores from the
// cache.
function artifacts(runs: Record<string, Record<string, readonly Ran[]>>) {
  return Object.fromEntries(
    Object.entries(runs).flatMap(([run, machines]) =>
      Object.entries(machines).flatMap(([artifact, tasks]) => [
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
          .flatMap(({ project, work, cpu, fileWall, files }) => [
            [
              `${run}/${artifact}/packages/${project}/test-results.xml`,
              report(work),
            ],
            ...(files === undefined
              ? []
              : [
                  [
                    `${run}/${artifact}/packages/${project}/test-cpu.jsonl`,
                    Object.entries(files)
                      .map(
                        ([file, wall]) =>
                          `${JSON.stringify({ file, cpu: wall * 60, wall: wall * 60 })}\n`,
                      )
                      .join(''),
                  ],
                ]),
            ...(cpu === undefined
              ? []
              : [
                  [
                    `${run}/${artifact}/packages/${project}/test-cpu.jsonl`,
                    cpuLines(cpu, fileWall),
                  ],
                ]),
          ]),
      ]),
    ),
  );
}

async function split(
  graph: ReturnType<typeof taskGraph>,
  folder: string,
  {
    minutes = 5,
    machines = 8,
    cpus = 1,
    cache = 'used',
    workspace,
  }: {
    minutes?: number;
    machines?: number;
    cpus?: number;
    cache?: string;
    /** The folder that it runs in: the workspace root of the task graph. */
    workspace?: string;
  } = {},
) {
  const { exitCode, stdout, stderr } = await new Command(
    process.execPath,
    [
      '--no-warnings',
      main,
      '--profiles',
      folder,
      '--minutes',
      String(minutes),
      '--machines',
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
  const matrix: {
    include: {
      machine: number;
      projects: string;
      shard: string;
      files: string;
    }[];
  } = JSON.parse(output['matrix'] ?? '');
  return { machines: Number(output['machines']), include: matrix.include };
}

// The test commands that @zukhruf/nx/test infers (packages/nx/src/test/
// plugin.ts): in zukhruf, the runner's source with the source condition; in a
// repo that installs @zukhruf/nx, the runner of its build.
const reporters =
  '--test-timeout=300000 --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=test-results.xml --selection="src/**/*.test.ts" {args}';
const sharded = [
  { machine: 1, projects: 'nx', shard: '1/2', files: '' },
  { machine: 2, projects: 'nx', shard: '2/2', files: '' },
  { machine: 3, projects: 'async', shard: '', files: '' },
];
const whole = [
  { machine: 1, projects: 'nx', shard: '', files: '' },
  { machine: 2, projects: 'async', shard: '', files: '' },
];

void test.each(
  [
    {
      runs: 'node --test',
      command: 'node --test --no-warnings {args}',
      include: sharded,
    },
    {
      runs: "the runner of @zukhruf/nx's source, after a flag of Node",
      command: `node --conditions=@zukhruf/source "../nx/src/test/scripts/run.ts" --test --no-warnings --failed-first="../../node_modules/.cache/@zukhruf/nx/test/packages/nx/failed-first.json" ${reporters}`,
      include: sharded,
    },
    {
      runs: "the runner of @zukhruf/nx's build",
      command: `node "../../node_modules/@zukhruf/nx/dist/test/scripts/run.js" --test --no-warnings --failed-first="../../node_modules/.cache/@zukhruf/nx/test/packages/nx/failed-first.json" ${reporters}`,
      include: sharded,
    },
    { runs: 'vitest', command: 'vitest run', include: whole },
    {
      runs: 'a script of its own that takes --test',
      command: 'node "scripts/seed.ts" --test {args}',
      include: whole,
    },
  ],
  (row) =>
    test(`a task longer than the target whose command runs ${row.runs} is ${row.include === sharded ? 'split with --test-shard, one shard on each machine' : 'kept whole'}`, async () => {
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

      // Act
      const plan = await split(
        taskGraph([{ name: 'nx', command: row.command }, { name: 'async' }]),
        folder.path,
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
      { machine: 1, projects: 'a,d', shard: '', files: '' },
      { machine: 2, projects: 'b,c', shard: '', files: '' },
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
      { machine: 1, projects: 'p1,p3,p5,p7', shard: '', files: '' },
      { machine: 2, projects: 'p2,p4,p6,p8', shard: '', files: '' },
    ],
  });
});

void test.each(
  [
    {
      work: 14,
      include: [{ machine: 1, projects: 'nx,async', shard: '', files: '' }],
    },
    {
      work: 18,
      include: [
        { machine: 1, projects: 'nx', shard: '1/2', files: '' },
        { machine: 2, projects: 'nx', shard: '2/2', files: '' },
        { machine: 3, projects: 'async', shard: '', files: '' },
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

      // Act
      const plan = await split(
        taskGraph([{ name: 'nx' }, { name: 'async' }]),
        folder.path,
        { cpus: 4 },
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
    { machine: 1, projects: 'testing', shard: '', files: '' },
    { machine: 2, projects: 'a,b,c,d', shard: '', files: '' },
  ]);
});

test('the newest run with the reports of a task gives its work, the reports of its shards add up, a result from the cache counts and a failure does not', async () => {
  // Arrange: in the newest run nx failed after 30 minutes. Before it, its two
  // shards of 4 minutes came from the local and the remote cache, and before
  // that it ran whole in 2 minutes. 8 minutes take two shards; 30 would take
  // more, and 2 would take one machine.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '103': {
        'test-1': [{ project: 'nx', work: 30, at: 3, status: 'failure' }],
      },
      '102': {
        'test-1': [{ project: 'nx', work: 4, at: 2, status: 'local-cache' }],
        'test-2': [{ project: 'nx', work: 4, at: 2, status: 'remote-cache' }],
      },
      '101': { 'test-1': [{ project: 'nx', work: 2, at: 1 }] },
    }),
  });

  // Act
  const plan = await split(taskGraph([{ name: 'nx' }]), folder.path);

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', shard: '1/2', files: '' },
    { machine: 2, projects: 'nx', shard: '2/2', files: '' },
  ]);
});

test('a task with no measurement does the average work of the measured ones', async () => {
  // Arrange: new counts as 4 minutes, the average of 6 and 2, so it comes
  // before b; as 0 it would come after b, and as 6 or 7 it would need a third
  // machine.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'a', work: 6 },
          { project: 'b', work: 2 },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([{ name: 'a' }, { name: 'b' }, { name: 'new' }]),
    folder.path,
    { minutes: 7 },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a', shard: '', files: '' },
    { machine: 2, projects: 'new,b', shard: '', files: '' },
  ]);
});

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
  assert.deepStrictEqual(
    plan.include.map(({ projects }) => projects),
    ['a,d', 'b,e', 'c'],
  );
});

test('when the shards would need more machines than allowed, each shard is larger', async () => {
  // Arrange: at 5 minutes nx needs four shards; with three machines and one
  // for async, it gets two.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'nx', work: 20 },
          { project: 'async', work: 1 },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([{ name: 'nx' }, { name: 'async' }]),
    folder.path,
    { machines: 3 },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', shard: '1/2', files: '' },
    { machine: 2, projects: 'nx', shard: '2/2', files: '' },
    { machine: 3, projects: 'async', shard: '', files: '' },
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
  // machines, nx in three shards of 5 leaves one machine for a and b at 6;
  // nx in two shards of 7.5 leaves one for each. Nothing fits 5.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'nx', work: 45 },
          { project: 'a', work: 12 },
          { project: 'b', work: 12 },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([
      { name: 'nx' },
      { name: 'a', command: 'vitest run' },
      { name: 'b', command: 'vitest run' },
    ]),
    folder.path,
    { machines: 4, cpus: 4 },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', shard: '1/3', files: '' },
    { machine: 2, projects: 'nx', shard: '2/3', files: '' },
    { machine: 3, projects: 'nx', shard: '3/3', files: '' },
    { machine: 4, projects: 'a,b', shard: '', files: '' },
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
      { machine: 1, projects: 'a,c', shard: '', files: '' },
      { machine: 2, projects: 'b,d', shard: '', files: '' },
    ],
  });
});

test('a task whose run wrote no CPU lines counts by its work alone', async () => {
  // Arrange: on 4 CPUs a's CPU takes 16 / 4 = 4 minutes and b's work 6 / 3 =
  // 2, so they fit one machine of 5. Had b's CPU counted as its work, or as
  // a's CPU, their CPU would take 22 / 4 or 32 / 4, over 5.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': [
          { project: 'a', work: 1, cpu: 16 },
          { project: 'b', work: 6 },
        ],
      },
    }),
  });

  // Act
  const plan = await split(
    taskGraph([{ name: 'a' }, { name: 'b' }]),
    folder.path,
    { cpus: 4 },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a,b', shard: '', files: '' },
  ]);
});

void test.each(
  [
    {
      lines:
        'with the wall time of each file, its work is their wall time, as its suites leave out the start-up of each file',
      fileWall: 8,
      include: [
        { machine: 1, projects: 'a,c', shard: '', files: '' },
        { machine: 2, projects: 'b,d', shard: '', files: '' },
      ],
    },
    {
      lines:
        'without the wall time of each file, its work is the time of its suites',
      fileWall: undefined,
      include: [{ machine: 1, projects: 'a,b,c,d', shard: '', files: '' }],
    },
  ],
  (row) =>
    test(`a task whose CPU lines come ${row.lines}`, async () => {
      // Arrange: four tasks of 1 minute of suite time and CPU each. On 4 CPUs
      // their suites take 4 / 4 = 1 minute on one machine; 8 minutes of wall
      // time each take 32 / 4 = 8, over the target of 5, and 16 / 4 = 4 on
      // each of two.
      const projects = ['a', 'b', 'c', 'd'];
      await using folder = await new TemporaryFiles().directory('test-split-', {
        files: artifacts({
          '101': {
            'test-1': projects.map((project) => ({
              project,
              work: 1,
              cpu: 1,
              ...(row.fileWall === undefined ? {} : { fileWall: row.fileWall }),
            })),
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
      assert.deepStrictEqual(plan.include, row.include);
    }),
);

test('a task whose CPU lines of one run have the wall time of only some files counts by the time of its suites', async () => {
  // Arrange: each task ran in two shards, of half a minute of suite time each,
  // and only the lines of the first have 8 minutes of wall time. On 4 CPUs
  // their suites take 4 / 4 = 1 minute on one machine; the wall time of the
  // lines that have it would take 32 / 4 = 8, two machines.
  const projects = ['a', 'b', 'c', 'd'];
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': {
        'test-1': projects.map((project) => ({
          project,
          work: 0.5,
          cpu: 1,
          fileWall: 8,
        })),
        'test-2': projects.map((project) => ({ project, work: 0.5, cpu: 1 })),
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
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'a,b,c,d', shard: '', files: '' },
  ]);
});

test('the CPU lines of a task from the cache count, and those of a task that failed do not', async () => {
  // Arrange: on 4 CPUs, the 30 minutes of CPU that the cache restored take
  // 7.5, two shards of 5 or less; the 100 of the failure would take five, and
  // the work alone one machine.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '102': {
        'test-1': [
          { project: 'nx', work: 1, cpu: 100, at: 2, status: 'failure' },
        ],
      },
      '101': {
        'test-1': [
          { project: 'nx', work: 1, cpu: 30, at: 1, status: 'remote-cache' },
        ],
      },
    }),
  });

  // Act
  const plan = await split(taskGraph([{ name: 'nx' }]), folder.path, {
    cpus: 4,
  });

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', shard: '1/2', files: '' },
    { machine: 2, projects: 'nx', shard: '2/2', files: '' },
  ]);
});

void test.each(
  [
    {
      cache: 'skipped',
      include: [
        { machine: 1, projects: 'a', shard: '', files: '' },
        { machine: 2, projects: 'b', shard: '', files: '' },
      ],
    },
    {
      cache: 'used',
      include: [{ machine: 1, projects: 'a,b', shard: '', files: '' }],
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
    { machine: 1, projects: 'a,b', shard: '', files: '' },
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
    { machine: 1, projects: 'a', shard: '', files: '' },
    { machine: 2, projects: 'b', shard: '', files: '' },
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
    { machine: 1, projects: 'a,b', shard: '', files: '' },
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
    { machine: 1, projects: 'a', shard: '', files: '' },
    { machine: 2, projects: 'b', shard: '', files: '' },
  ]);
});

// A test command of @zukhruf/nx/test that selects its files by a glob.
const selecting =
  'node --test --no-warnings --selection="src/**/*.test.ts" {args}';

// A checkout of the workspace with the files, empty, at their paths.
function checkout(files: readonly string[]) {
  return new TemporaryFiles().directory('test-split-checkout-', {
    files: Object.fromEntries(files.map((file) => [file, ''])),
  });
}

test('a task split by the wall time of its files gets pieces of balanced time that --test-shard would not deal, and the matrix carries the files of each piece', async () => {
  // Arrange: nx's files take 7, 5, 4, 3 and 1 minutes, 20 in all, which take
  // two pieces of 10 within the target of 10. Longest first, a and d take 10
  // and b, c and e take 10; --test-shard=i/2 would deal a, c and e (12) and b
  // and d (8).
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
      shard: '',
      files: 'src/a.test.ts src/d.test.ts',
    },
    {
      machine: 2,
      projects: 'nx',
      shard: '',
      files: 'src/b.test.ts src/c.test.ts src/e.test.ts',
    },
    { machine: 3, projects: 'async', shard: '', files: '' },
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
      shard: '',
      files: 'src/a.test.ts src/c.test.ts',
    },
    {
      machine: 2,
      projects: 'nx',
      shard: '',
      files: 'src/b.test.ts src/new.test.ts',
    },
  ]);
});

test('a task that selects its files but whose run has no wall time of each file is split with --test-shard', async () => {
  // Arrange: 8 minutes of work and CPU take two shards of the target of 5.
  await using folder = await new TemporaryFiles().directory('test-split-', {
    files: artifacts({
      '101': { 'test-1': [{ project: 'nx', work: 8, cpu: 8 }] },
    }),
  });
  await using workspace = await checkout([
    'packages/nx/src/a.test.ts',
    'packages/nx/src/b.test.ts',
  ]);

  // Act
  const plan = await split(
    taskGraph([{ name: 'nx', command: selecting }]),
    folder.path,
    { workspace: workspace.path },
  );

  // Assert
  assert.deepStrictEqual(plan.include, [
    { machine: 1, projects: 'nx', shard: '1/2', files: '' },
    { machine: 2, projects: 'nx', shard: '2/2', files: '' },
  ]);
});
