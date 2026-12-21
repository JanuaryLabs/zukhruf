// Plans the test machines of a CI run. Pipe it the task graph of the tasks to
// split, and give it the artifacts of earlier runs, one folder per run, and
// the CPUs of a test machine:
//
//   npx nx affected -t test --graph=stdout |
//     node tools/test-split/src/main.ts --profiles <dir> --minutes 5 --machines 12 --cpus 4
//
// A run's folder holds a folder for each artifact, as gh run download lays
// them out, with the Nx profile `.nx/nx-profile.json`, and the JUnit report
// `<project root>/test-results.xml` and the CPU seconds of each test file
// `<project root>/test-cpu.jsonl` of each project that its machine tested.
// The profile tells which tasks ran or came from the cache, and so have their
// reports, and which failed or were skipped; the reports give the work and the
// CPU of their tests (plan.ts, packages/nx ADR 0030).
//
// It prints `matrix=<json>` and `machines=<count>` for GITHUB_OUTPUT, and the
// plan to stderr. Each entry of the matrix has `projects`, for
// `nx run-many -t test --projects`, and `shard`, empty or the `i/k` of
// `--test-shard` for its one project.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

import {
  type Run,
  type Task,
  type TraceEvent,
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

const { values } = parseArgs({
  options: {
    profiles: { type: 'string' },
    minutes: { type: 'string' },
    machines: { type: 'string' },
    cpus: { type: 'string' },
  },
});

const options = {
  target: positive('minutes') * 60_000,
  machines: Math.floor(positive('machines')),
  cpus: Math.floor(positive('cpus')),
};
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
  };
}

const { graph, tasks }: TaskGraphOutput = JSON.parse(await text(process.stdin));
const testTasks: Task[] = Object.values(tasks.tasks)
  .filter((task) => task.target.target === target)
  .map(({ target: { project }, parallelism }) => ({
    project,
    alone: !parallelism,
    shardable: nodeTest.test(
      graph.nodes[project]?.data.targets[target]?.options?.command ?? '',
    ),
  }));
const roots = new Map(
  Object.entries(graph.nodes).map(([project, { data }]) => [
    project,
    data.root,
  ]),
);

const works = measured(await runs(profiles), target, roots);
const machines = plan(testTasks, works, options);

for (const [index, machine] of machines.entries()) {
  const names =
    machine.kind === 'shard'
      ? `${machine.project} (shard ${machine.shard})`
      : machine.tasks
          .map(
            ({ task, work, cpu }) =>
              `${task.project} (${works.has(task.project) ? `${minutes(work)} min of work, ${cpu === undefined ? 'no CPU measure' : `${minutes(cpu)} min of CPU`}` : 'not measured'})`,
          )
          .join(', ');
  console.error(
    `Machine ${index + 1}: ${minutes(machine.duration)} min: ${names}`,
  );
}

const include = machines.map((machine, index) => ({
  machine: index + 1,
  projects:
    machine.kind === 'shard'
      ? machine.project
      : machine.tasks.map(({ task }) => task.project).join(','),
  shard: machine.kind === 'shard' ? machine.shard : '',
}));
process.stdout.write(
  `matrix=${JSON.stringify({ include })}\nmachines=${include.length}\n`,
);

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
