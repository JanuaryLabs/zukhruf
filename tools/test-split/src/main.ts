// Plans the test machines of a CI run. Pipe it the task graph of the tasks to
// split, and give it the artifacts of earlier runs, one folder per run, and
// the CPUs of a test machine:
//
//   npx nx affected -t test --graph=stdout |
//     node tools/test-split/src/main.ts --profiles <dir> --minutes 5 --machines 12 --cpus 4
//
// A run's folder holds a folder for each artifact, as gh run download lays
// them out, with the Nx profile `.nx/nx-profile.json`, and the JUnit report
// `<project root>/test-results.xml` and the CPU and wall seconds of each test
// file `<project root>/test-cpu.jsonl` of each project that its machine
// tested.
// The profile tells which tasks ran or came from the cache, and so have their
// reports, and which failed or were skipped; the reports give the work and the
// CPU of their tests (plan.ts, packages/nx ADR 0030).
//
// When NX_SKIP_NX_CACHE is 'true', as ci.yml sets it for a manual or
// scheduled run, every machine runs the builds that its tests depend on,
// which a run with the cache restores, so the plan adds their time from the
// profiles of the runs that ran them (#9581).
//
// It prints `matrix=<json>` and `machines=<count>` for GITHUB_OUTPUT, and the
// plan to stderr. Each entry of the matrix has `projects`, for
// `nx run-many -t test --projects`, `shard`, empty or the `i/k` of
// `--test-shard` for its one project, and `files`, empty or the test files
// of its one project, by their paths from the project root and split by
// spaces, to forward after `--`. The files are a piece of a project whose
// test files the plan deals by their wall time, as --test-shard deals them
// blind to it (#9597, plan.ts): the files that the `--selection` globs of its
// test command find in the project root, as Node's test runner globs them, at
// the checkout that it runs in, which must be the workspace root.
import { glob, readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

import {
  type Builds,
  type Machine,
  type Run,
  type Runner,
  type Task,
  type TraceEvent,
  building,
  built,
  measured,
  plan,
} from './plan.ts';

const target = 'test';
const report = 'test-results.xml';
const cpuReport = 'test-cpu.jsonl';
// Matches a command that runs Node's test runner, which `--test-shard=i/k`
// cuts. Two forms: `node --test`, and the runner of @zukhruf/nx/test
// (`node "<path>/test/scripts/run.ts" --test`, or `run.js` when installed),
// which passes its flags to `node --test`. Node flags can come first.
const nodeTest =
  /^node(?: -\S+)*(?: "[^"]*[/\\]test[/\\]scripts[/\\]run\.[jt]s")? --test(?: |$)/;
// The globs that the test target of @zukhruf/nx/test gives its runner, which
// runs them when it is forwarded no test file.
const selection = /--selection=(?:"([^"]*)"|(\S+))/g;

const { values } = parseArgs({
  options: {
    profiles: { type: 'string' },
    minutes: { type: 'string' },
    machines: { type: 'string' },
    cpus: { type: 'string' },
  },
});

const profiles = values.profiles;
if (profiles === undefined) {
  throw new Error('--profiles is required: a folder with one folder per run');
}

interface TaskGraphOutput {
  readonly graph: {
    readonly nodes: Record<
      string,
      {
        readonly data: {
          readonly root: string;
          readonly targets: Record<
            string,
            { readonly options?: { readonly command?: string } }
          >;
        };
      }
    >;
  };
  readonly tasks: {
    readonly tasks: Record<
      string,
      {
        readonly target: { readonly project: string; readonly target: string };
        readonly parallelism: boolean;
      }
    >;
    readonly dependencies: Record<string, readonly { readonly id: string }[]>;
  };
}

const { graph, tasks }: TaskGraphOutput = JSON.parse(await text(process.stdin));
const roots = new Map(
  Object.entries(graph.nodes).map(([project, { data }]) => [
    project,
    data.root,
  ]),
);
const testTasks: Task[] = await Promise.all(
  Object.entries(tasks.tasks)
    .filter(([, task]) => task.target.target === target)
    .map(async ([id, { target: task, parallelism }]) => ({
      project: task.project,
      alone: !parallelism,
      runner: await runner(
        graph.nodes[task.project]?.data.targets[target]?.options?.command ?? '',
        roots.get(task.project) ?? '',
      ),
      dependencies: needs(id),
    })),
);

const earlier = await runs(profiles);
const works = measured(earlier, target, roots);
const builds: Builds =
  process.env['NX_SKIP_NX_CACHE'] === 'true'
    ? {
        from: 'run',
        times: built(
          earlier,
          new Set(testTasks.flatMap(({ dependencies }) => dependencies)),
        ),
      }
    : { from: 'cache' };
const options = {
  target: positive('minutes') * 60_000,
  machines: Math.floor(positive('machines')),
  cpus: Math.floor(positive('cpus')),
  builds,
};
const machines = plan(testTasks, works, options);

for (const [index, machine] of machines.entries()) {
  const names = describe(machine);
  const own =
    machine.kind !== 'tasks'
      ? testTasks.filter(({ project }) => project === machine.project)
      : machine.tasks.map(({ task }) => task);
  const dependencyBuilds =
    options.builds.from === 'run'
      ? ` (${minutes(building(own, options))} min of dependency builds)`
      : '';
  console.error(
    `Machine ${index + 1}: ${minutes(machine.duration)} min${dependencyBuilds}: ${names}`,
  );
}

const include = machines.map((machine, index) => ({
  machine: index + 1,
  projects:
    machine.kind === 'tasks'
      ? machine.tasks.map(({ task }) => task.project).join(',')
      : machine.project,
  shard: machine.kind === 'shard' ? machine.shard : '',
  files: machine.kind === 'files' ? machine.files.join(' ') : '',
}));
process.stdout.write(
  `matrix=${JSON.stringify({ include })}\nmachines=${include.length}\n`,
);

// The ids of the tasks other than tests that the task needs, and those that
// they need, as `<project>:<target>`, the target of a profile's event.
function needs(id: string): string[] {
  const found = new Set<string>();
  const visited = new Set([id]);
  for (const next of visited) {
    for (const { id: dependency } of tasks.dependencies[next] ?? []) {
      const task = tasks.tasks[dependency];
      if (task !== undefined && !visited.has(dependency)) {
        visited.add(dependency);
        if (task.target.target !== target) {
          found.add(`${task.target.project}:${task.target.target}`);
        }
      }
    }
  }
  return [...found];
}

function describe(machine: Machine): string {
  switch (machine.kind) {
    case 'shard':
      return `${machine.project} (shard ${machine.shard})`;
    case 'files':
      return `${machine.project} (${machine.files.length} test files)`;
    case 'tasks':
      return machine.tasks
        .map(
          ({ task, work, cpu }) =>
            `${task.project} (${works.has(task.project) ? `${minutes(work)} min of work, ${cpu === undefined ? 'no CPU measure' : `${minutes(cpu)} min of CPU`}` : 'not measured'})`,
        )
        .join(', ');
  }
}

async function runner(command: string, root: string): Promise<Runner> {
  if (!nodeTest.test(command)) {
    return { kind: 'other' };
  }
  const globs = command
    .matchAll(selection)
    .map(([, quoted, bare]) => quoted ?? bare ?? '')
    .toArray();
  if (globs.length === 0) {
    return { kind: 'node-test' };
  }
  // As Node's test runner globs its patterns: no file under node_modules.
  const files = await Array.fromAsync(
    glob(globs, {
      cwd: root,
      exclude: (path) => basename(path) === 'node_modules',
    }),
  );
  return { kind: 'selection', files: [...new Set(files)] };
}

function positive(name: 'minutes' | 'machines' | 'cpus') {
  const value = Number(values[name]);
  if (!(value > 0)) {
    throw new Error(`--${name} must be a number above 0, got ${values[name]}`);
  }
  return value;
}

function minutes(milliseconds: number) {
  return (milliseconds / 60_000).toFixed(1);
}

// One folder per run, holding a folder per artifact. No folder means no
// earlier run.
async function runs(folder: string): Promise<Run[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
        return [];
      }
      throw error;
    },
  );
  return Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const run = join(folder, entry.name);
        const files = await readdir(run, { recursive: true });
        const traces = await Promise.all(
          files
            .filter(
              (file) =>
                file === 'nx-profile.json' || file.endsWith('/nx-profile.json'),
            )
            .map(async (file): Promise<TraceEvent[]> =>
              JSON.parse(await readFile(join(run, file), 'utf8')),
            ),
        );
        // `<artifact>/<project root>/test-results.xml`, and beside it the
        // `test-cpu.jsonl` of the same machine when its runner wrote one.
        const kept = new Set(files);
        const reports = await Promise.all(
          files
            .filter((file) => file.endsWith(`/${report}`))
            .map(async (file) => {
              const folder = file.slice(0, -`/${report}`.length);
              const cpu = `${folder}/${cpuReport}`;
              return {
                root: folder.slice(folder.indexOf('/') + 1),
                xml: await readFile(join(run, file), 'utf8'),
                ...(kept.has(cpu)
                  ? { cpu: await readFile(join(run, cpu), 'utf8') }
                  : {}),
              };
            }),
        );
        return {
          events: traces.flat(),
          reports: new Map(
            Map.groupBy(reports, ({ root }) => root)
              .entries()
              .map(([root, found]) => [
                root,
                found.map(({ root: _, ...entry }) => entry),
              ]),
          ),
        };
      }),
  );
}
