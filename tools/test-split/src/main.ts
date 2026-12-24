// Plans the test machines of a CI run from the task graph on stdin. Run it in
// the workspace root, where it globs the test files:
//
//   npx nx affected -t test --graph=graph.json
//   node main.ts --profiles <dir> --target-minutes 5 --max-machines 12 --cpus 4 < graph.json
//
// --profiles holds a folder per earlier run, each with a folder per artifact,
// as `gh run download` lays them out:
//
//   .nx/nx-profile.json            which tasks ran, came from the cache or failed
//   <project root>/test-cpu.jsonl  the seconds of each test file
//   machine.json                   {"setup": <seconds before the tests>}
//
// It prints `matrix=<json>` and `machines=<count>` for GITHUB_OUTPUT, and the
// plan to stderr. A matrix entry has `projects`, for `nx run-many --projects`,
// and `files`: empty, or the files of its one project to forward after `--`,
// split by spaces.
//
// With NX_SKIP_NX_CACHE 'true' every machine runs the builds that its tests
// depend on, so the plan adds their time.
//
// This file and plan.ts run from a download with no node_modules: import only
// Node's own modules.
import { glob, readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

import {
  type Builds,
  type Machine,
  type Options,
  type Run,
  type Runner,
  type Task,
  type TimedFile,
  type TraceEvent,
  building,
  built,
  measured,
  newestFirst,
  plan,
} from './plan.ts';

const target = 'test';
// The globs that the test target of @zukhruf/nx/test gives its runner, which
// runs them when it is forwarded no test file.
const selection = /--selection=(?:"([^"]*)"|(\S+))/g;

const { values } = parseArgs({
  options: {
    profiles: { type: 'string' },
    'target-minutes': { type: 'string' },
    'max-machines': { type: 'string' },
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
            { readonly options?: { readonly command?: unknown } }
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

const output: unknown = JSON.parse(await text(process.stdin));
if (!isTaskGraphOutput(output)) {
  throw new Error('the input holds no task graph of nx --graph');
}
const { graph, tasks } = output;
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
        commandText(
          graph.nodes[task.project]?.data.targets[target]?.options?.command,
        ),
        roots.get(task.project) ?? '',
      ),
      dependencies: needs(id),
    })),
);

const earlier = newestFirst(await runs(profiles));
const times = measured(earlier, target, roots);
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
const options: Options = {
  target: positive('target-minutes') * 60_000,
  setup: Math.max(
    0,
    ...(earlier.find(({ setups }) => setups.length > 0)?.setups ?? []),
  ),
  machines: Math.floor(positive('max-machines')),
  cpus: Math.floor(positive('cpus')),
  builds,
};
if (options.setup >= options.target) {
  warn(
    `the setup of a machine takes ${minutes(options.setup)} min, which leaves its tests nothing of the target of ${minutes(options.target)} min, so the plan takes up to ${options.machines} machines`,
  );
}
const machines = plan(testTasks, times, options);

if (times.size === 0) {
  console.error(
    'No earlier run measured a test file, so the plan deals the files evenly by count',
  );
}
for (const [index, machine] of machines.entries()) {
  console.error(
    `Machine ${index + 1}: ${times.size === 0 ? '' : `${duration(machine)}: `}${describe(machine)}`,
  );
}

const include = machines.map((machine, index) => ({
  machine: index + 1,
  projects:
    machine.kind === 'tasks'
      ? machine.tasks.map(({ task }) => task.project).join(',')
      : machine.project,
  files: machine.kind === 'files' ? machine.files.join(' ') : '',
}));
process.stdout.write(
  `matrix=${JSON.stringify({ include })}\nmachines=${include.length}\n`,
);

function commandText(command: unknown): string {
  return typeof command === 'string' ? command : '';
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isTaskGraphOutput(value: unknown): value is TaskGraphOutput {
  return (
    isObject(value) &&
    'graph' in value &&
    isObject(value.graph) &&
    'nodes' in value.graph &&
    isObject(value.graph.nodes) &&
    Object.values(value.graph.nodes).every(isNode) &&
    'tasks' in value &&
    isObject(value.tasks) &&
    'tasks' in value.tasks &&
    isObject(value.tasks.tasks) &&
    Object.values(value.tasks.tasks).every(isTask) &&
    'dependencies' in value.tasks &&
    isObject(value.tasks.dependencies) &&
    Object.values(value.tasks.dependencies).every(
      (ids) => Array.isArray(ids) && ids.every(isDependency),
    )
  );
}

function isNode(node: unknown): boolean {
  return (
    isObject(node) &&
    'data' in node &&
    isObject(node.data) &&
    'root' in node.data &&
    typeof node.data.root === 'string' &&
    'targets' in node.data &&
    isObject(node.data.targets)
  );
}

function isTask(task: unknown): boolean {
  return (
    isObject(task) &&
    'target' in task &&
    isObject(task.target) &&
    'project' in task.target &&
    typeof task.target.project === 'string' &&
    'target' in task.target &&
    typeof task.target.target === 'string' &&
    'parallelism' in task &&
    typeof task.parallelism === 'boolean'
  );
}

function isDependency(dependency: unknown): boolean {
  return (
    isObject(dependency) &&
    'id' in dependency &&
    typeof dependency.id === 'string'
  );
}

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

function duration(machine: Machine): string {
  const own =
    machine.kind === 'files'
      ? testTasks.filter(({ project }) => project === machine.project)
      : machine.tasks.map(({ task }) => task);
  const parts = [
    ...(options.setup > 0 ? [`${minutes(options.setup)} min of setup`] : []),
    ...(options.builds.from === 'run'
      ? [`${minutes(building(own, options))} min of dependency builds`]
      : []),
  ];
  return `${minutes(options.setup + machine.duration)} min${parts.length > 0 ? ` (${parts.join(', ')})` : ''}`;
}

function describe(machine: Machine): string {
  switch (machine.kind) {
    case 'files':
      return `${machine.project} (${machine.files.length} test files)`;
    case 'tasks':
      return machine.tasks
        .map(
          ({ task, wall, cpu }) =>
            `${task.project} (${times.has(task.project) ? `${minutes(wall)} min of work, ${minutes(cpu)} min of CPU` : task.runner.kind === 'selection' ? `${task.runner.files.length} test files, not measured` : 'not measured'})`,
        )
        .join(', ');
  }
}

async function runner(command: string, root: string): Promise<Runner> {
  const globs = command
    .matchAll(selection)
    .map(([, quoted, bare]) => quoted ?? bare ?? '')
    .toArray();
  if (globs.length === 0) {
    return { kind: 'whole' };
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

function positive(name: 'target-minutes' | 'max-machines' | 'cpus') {
  const value = Number(values[name]);
  if (!(value > 0)) {
    throw new Error(
      `--${name} must be a number above 0, got ${String(values[name])}`,
    );
  }
  return value;
}

function minutes(milliseconds: number) {
  return (milliseconds / 60_000).toFixed(1);
}

function warn(message: string) {
  console.error(`Warning: ${message}`);
}

// No folder means no earlier run.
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
      .map((entry) => earlierRun(join(folder, entry.name))),
  );
}

async function earlierRun(folder: string): Promise<Run> {
  const paths = await readdir(folder, { recursive: true });
  const named = (name: string) =>
    paths.filter((path) => basename(path) === name);
  const events = await Promise.all(
    named('nx-profile.json').map((path) =>
      report(join(folder, path), traceEvents),
    ),
  );
  const files = await Promise.all(
    named('test-cpu.jsonl').map(async (path) => ({
      // `<artifact>/<project root>`; Nx names the workspace root '.'.
      root: dirname(path).split('/').slice(1).join('/') || '.',
      timed: await report(join(folder, path), timedFiles),
    })),
  );
  const setups = await Promise.all(
    named('machine.json')
      .filter((path) => path.split('/').length === 2)
      .map((path) => report(join(folder, path), setupTime)),
  );
  return {
    events: events.flatMap((found) => found ?? []),
    files: new Map(
      Map.groupBy(files, ({ root }) => root)
        .entries()
        .map(([root, found]) => [
          root,
          found.flatMap(({ timed }) => timed ?? []),
        ]),
    ),
    setups: setups.filter((setup) => setup !== undefined),
  };
}

// What `parse` reads in the file. A file that cannot be read, or in which it
// finds no report, counts as missing: a plan without it still runs every test.
async function report<T>(
  path: string,
  parse: (content: string) => T | undefined,
): Promise<T | undefined> {
  let found: T | undefined;
  try {
    found = parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (
      !(error instanceof SyntaxError) &&
      !(Error.isError(error) && 'code' in error)
    ) {
      throw error;
    }
  }
  if (found === undefined) {
    warn(`${path} is not a readable report, so the plan counts it as missing`);
  }
  return found;
}

function traceEvents(content: string): TraceEvent[] | undefined {
  const events: unknown = JSON.parse(content);
  return Array.isArray(events) &&
    events.every((event) => typeof event === 'object' && event !== null)
    ? events
    : undefined;
}

function setupTime(content: string): number | undefined {
  const machine: unknown = JSON.parse(content);
  return typeof machine === 'object' &&
    machine !== null &&
    'setup' in machine &&
    typeof machine.setup === 'number' &&
    machine.setup >= 0
    ? machine.setup * 1000
    : undefined;
}

// One line for each test file: `{"file": <path>, "cpu": <seconds>, "wall":
// <seconds>}`. A line with no wall time is no measure.
function timedFiles(content: string): TimedFile[] | undefined {
  const timed: TimedFile[] = [];
  for (const line of content.split('\n')) {
    if (line.trim() === '') continue;
    const entry: unknown = JSON.parse(line);
    if (typeof entry !== 'object' || entry === null) return undefined;
    if (!('wall' in entry)) continue;
    if (
      !('file' in entry) ||
      typeof entry.file !== 'string' ||
      !('cpu' in entry) ||
      typeof entry.cpu !== 'number' ||
      typeof entry.wall !== 'number'
    ) {
      return undefined;
    }
    timed.push({
      file: entry.file,
      wall: entry.wall * 1000,
      cpu: entry.cpu * 1000,
    });
  }
  return timed;
}
