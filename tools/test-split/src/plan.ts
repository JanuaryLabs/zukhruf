// Deals the affected test tasks to machines by the work of their tests.
//
// Every test file of a machine runs on one of its `cpus` permits, however many
// Nx tasks run at once (packages/nx ADR 0030), so the tasks of a machine share
// its CPUs. A task has two measures, both of which the runner of
// @zukhruf/nx/test writes on Linux for each test file. Its work is the wall
// time of its test files' processes, added up, less each one's wait for a
// permit. The times of the top-level suites of its JUnit report leave out the
// start-up of each file's process and the loading of its modules: on manual
// run 51013482680, model-middleware took 194.5 s on its machine against 36.0 s
// of suite time over 31 files, and machines of many small projects ran about
// 1.5 times their plan (#9597). The wait is left out because it depends on the
// files that ran beside it. A run whose lines of a task lack the wall time
// gives the time of its suites instead. Its CPU is the CPU time of its test
// files' processes and of every process their tests started: a test that
// starts git, npm or an Nx build takes CPUs beyond its file's permit, and on
// 2026-12-21 the machines of such projects ran about twice as long as their
// work planned (#9503). A machine takes the longest of its work over `cpus`,
// its CPU over `cpus`, and the floor of each task: its work over `cpus - 1`,
// as one `node --test` starts at most os.availableParallelism() - 1 files at
// once, or its CPU over `cpus`. A task with no CPU measure counts by its work
// alone. A task with `parallelism: false` runs with no other task beside it,
// so it adds its floor. The span of a task in Nx is no measure: it depends on
// the tasks that ran beside it.
//
// A task whose floor is longer than the target, whose target is `node --test`,
// is split into k pieces, each on a machine of its own: one nx command cannot
// give a flag to one task only. The plan takes the fewest machines that keep
// each within the target. When no plan within the cap does, it takes the one
// whose longest machine is the shortest, so that the machines finish
// together.
//
// Node's `--test-shard=i/k` deals the files blind to their cost, so on manual
// run 51027259858 the shard 1/3 of `testing` took 8.4 minutes against 5.4
// planned, with its SQL Server and Docker tests, and its shard 3/3 took 4.4
// (#9597). So when the task's target selects its files by globs, and the run
// that measured it has the wall time of each file, the plan deals the files
// that the globs find at the checkout into the k pieces as CircleCI's
// timing-based split and Knapsack Pro do: longest first, each to the piece of
// the least wall time so far. A file that the run did not measure counts as
// its average file, and a file that it measured and that is gone is left out,
// so every file runs once. Each piece takes the floor of its own files. A
// task without the wall time of its files is split with `--test-shard`, as
// though its files took the same time.
//
// Before its tests, a machine runs the tasks that they depend on: the builds,
// and the `native` and `compile` targets. A run that uses the Nx cache restores
// them in about no time. A run that skips it (NX_SKIP_NX_CACHE, a manual or
// scheduled run) runs every one of them on every machine that needs it, and on
// run 50913913711 machine 8 the `native` builds took 340 s of a 444 s span
// whose tests the plan had weighed at 246 s (#9581). So a plan for such a run
// adds to each machine the builds that its tasks need, each counted once. Nx
// runs them side by side, but the tests that need one wait for it: in that run
// two `native` builds of 135 s and 205 s overlapped from the start, and the
// tests that needed them started only once each was done. The builds take the
// longest of their sum over `cpus` and the longest of them, as the tests do. A
// build's time is that of the newest run that ran it: a build restored from
// the cache tells nothing of its time, and one that no run ran counts nothing.
import { XMLParser } from 'fast-xml-parser';

export interface Task {
  readonly project: string;
  /** Nx runs it with no other task beside it (`parallelism: false`). */
  readonly alone: boolean;
  readonly runner: Runner;
  /**
   * The ids of the tasks other than tests that it needs, and those that they
   * need: the builds that run before it.
   */
  readonly dependencies: readonly string[];
}

/**
 * What runs the tests of a task: a runner that cannot be split, `node --test`,
 * which takes `--test-shard`, or `node --test` that selects its files by globs
 * and so also takes the files that they find, as forwarded test files, by
 * their paths from the project root.
 */
export type Runner =
  | { readonly kind: 'other' }
  | { readonly kind: 'node-test' }
  | { readonly kind: 'selection'; readonly files: readonly string[] };

/**
 * Where the tasks that the tests depend on come from: the Nx cache, or a run
 * of each on every machine that needs it, which takes its time in
 * milliseconds by its id (none when no run measured it).
 */
export type Builds =
  | { readonly from: 'cache' }
  | { readonly from: 'run'; readonly times: ReadonlyMap<string, number> };

export interface Options {
  /** The test time that one machine should take, in milliseconds. */
  readonly target: number;
  /** The most machines a plan takes. */
  readonly machines: number;
  /** The CPUs of a test machine: the permits of its test files. */
  readonly cpus: number;
  readonly builds: Builds;
}

export type Machine =
  | {
      readonly kind: 'shard';
      readonly project: string;
      readonly shard: string;
      readonly duration: number;
    }
  | {
      readonly kind: 'files';
      readonly project: string;
      /** Its test files, by their paths from the project root. */
      readonly files: readonly string[];
      readonly duration: number;
    }
  | {
      readonly kind: 'tasks';
      readonly tasks: readonly Weighed[];
      readonly duration: number;
    };

/** What the tests of a project took in a run, in milliseconds. */
export interface Measure {
  /**
   * The wall time of its test files' processes less their waits for a permit,
   * added up; the time of its top-level suites when a report of the run came
   * without it.
   */
  readonly work: number;
  /**
   * The CPU time of its test files' processes and of the processes they
   * waited for, added up; none when a report of the run came without it.
   */
  readonly cpu?: number;
  /**
   * The wall and CPU time of each test file by its path from the project
   * root, when every line of the run has its wall time.
   */
  readonly files?: ReadonlyMap<string, FileTime>;
}

interface FileTime {
  readonly wall: number;
  readonly cpu: number;
}

interface Weighed extends Measure {
  readonly task: Task;
}

/**
 * One event of the Chrome trace that Nx writes to NX_PROFILE: `ph` 'X' is a
 * task, `dur` its time in microseconds, `args.status` how it ended.
 */
export interface TraceEvent {
  readonly ph: string;
  readonly ts: number;
  readonly dur?: number;
  readonly args?: {
    readonly target?: { readonly project: string; readonly target: string };
    readonly status?: string;
  };
}

/**
 * What one machine kept of a project's test task: its JUnit report and, when
 * the runner wrote it, the JSON lines of its files' CPU seconds.
 */
export interface Report {
  readonly xml: string;
  readonly cpu?: string;
}

/**
 * The Nx profiles of a run's machines, and their reports by the root of their
 * project: one for each machine that ran it.
 */
export interface Run {
  readonly events: readonly TraceEvent[];
  readonly reports: ReadonlyMap<string, readonly Report[]>;
}

/** The Nx statuses of a task that ran or restored its report. */
const reported = new Set([
  'success',
  'local-cache',
  'local-cache-kept-existing',
  'remote-cache',
]);

/**
 * The measure of each project's test task from the newest run that has its
 * reports. A result from the cache counts: Nx restores the reports of the run
 * that made it, with that run's times, and only CI on main writes the remote
 * cache. A task that failed or was skipped does not. The reports of its shards
 * add up, its CPU counts only when every one of them has it, and its wall time
 * only when every line of them has it.
 */
export function measured(
  runs: readonly Run[],
  target: string,
  roots: ReadonlyMap<string, string>,
): Map<string, Measure> {
  const newestFirst = runs.toSorted(
    (a, b) => newest(b.events) - newest(a.events),
  );
  const works = new Map<string, Measure>();
  for (const { events, reports } of newestFirst) {
    const byProject = Map.groupBy(
      events.filter(
        (event) => event.ph === 'X' && event.args?.target?.target === target,
      ),
      (event) => event.args?.target?.project ?? '',
    );
    for (const [project, tasks] of byProject) {
      const kept = reports.get(roots.get(project) ?? '') ?? [];
      if (
        !works.has(project) &&
        kept.length > 0 &&
        tasks.every((event) => reported.has(event.args?.status ?? ''))
      ) {
        const suites = () =>
          kept.reduce((sum, { xml }) => sum + suiteTime(xml), 0);
        const lines = kept.flatMap(({ cpu }) =>
          cpu === undefined ? [] : [fileLines(cpu)],
        );
        if (lines.length < kept.length) {
          works.set(project, { work: suites() });
          continue;
        }
        const files = lines.flat();
        const timed = files.flatMap(({ file, cpu, wall }) =>
          wall === undefined ? [] : [{ file, cpu, wall }],
        );
        const cpu = files.reduce((sum, { cpu }) => sum + cpu, 0);
        if (timed.length < files.length) {
          works.set(project, { work: suites(), cpu });
          continue;
        }
        works.set(project, {
          work: timed.reduce((sum, { wall }) => sum + wall, 0),
          cpu,
          files: new Map(
            Map.groupBy(timed, ({ file }) => file)
              .entries()
              .map(([file, runs]) => [
                file,
                {
                  wall: runs.reduce((sum, { wall }) => sum + wall, 0),
                  cpu: runs.reduce((sum, { cpu }) => sum + cpu, 0),
                },
              ]),
          ),
        });
      }
    }
  }
  return works;
}

/**
 * The time of each task of `ids` in the newest run that ran it, the longest
 * of its machines: a task restored from the cache has no time of its build.
 */
export function built(
  runs: readonly Run[],
  ids: ReadonlySet<string>,
): Map<string, number> {
  const newestFirst = runs.toSorted(
    (a, b) => newest(b.events) - newest(a.events),
  );
  const times = new Map<string, number>();
  for (const { events } of newestFirst) {
    const ran = Map.groupBy(
      events.filter(
        (event) => event.ph === 'X' && event.args?.status === 'success',
      ),
      ({ args }) => `${args?.target?.project}:${args?.target?.target}`,
    );
    for (const [id, tasks] of ran) {
      if (ids.has(id) && !times.has(id)) {
        times.set(id, Math.max(...tasks.map(({ dur = 0 }) => dur / 1000)));
      }
    }
  }
  return times;
}

function newest(events: readonly TraceEvent[]) {
  return Math.max(...events.map((event) => event.ts));
}

// The <testsuite> elements of the top level of a report of `node --test`. The
// preload of @zukhruf/nx/test puts each synchronous batch of a file's
// top-level tests in a suite (packages/nx ADR 0026), and the batches of a file
// run one after another, so they add up to the time of its tests, without the
// start-up of its process.
const junit = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  isArray: (_tag, path) => path === 'testsuites.testsuite',
});

interface JUnitReport {
  /** An empty `<testsuites/>` parses to ''. */
  readonly testsuites?:
    { readonly testsuite?: { readonly time?: string }[] } | '';
}

function suiteTime(report: string) {
  const { testsuites }: JUnitReport = junit.parse(report);
  const suites = (testsuites || {}).testsuite ?? [];
  return suites.reduce((sum, { time }) => {
    const seconds = Number(time);
    if (time === undefined || !Number.isFinite(seconds)) {
      throw new Error(`A top-level <testsuite> has no time: ${time}`);
    }
    return sum + seconds * 1000;
  }, 0);
}

// The lines that the runner of @zukhruf/nx/test writes to test-cpu.jsonl, one
// for each test file: `{"file": <path>, "cpu": <seconds>, "wall": <seconds>}`.
// The times come out in milliseconds. A runner older than `wall` writes none.
function fileLines(
  lines: string,
): { file: string; cpu: number; wall?: number }[] {
  return lines
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      if (
        typeof entry !== 'object' ||
        entry === null ||
        !('file' in entry) ||
        typeof entry.file !== 'string'
      ) {
        throw new Error(`A line of test-cpu.jsonl has no file: ${line}`);
      }
      if (
        !('cpu' in entry) ||
        typeof entry.cpu !== 'number' ||
        !Number.isFinite(entry.cpu)
      ) {
        throw new Error(`A line of test-cpu.jsonl has no CPU seconds: ${line}`);
      }
      if (!('wall' in entry)) {
        return { file: entry.file, cpu: entry.cpu * 1000 };
      }
      if (typeof entry.wall !== 'number' || !Number.isFinite(entry.wall)) {
        throw new Error(
          `A line of test-cpu.jsonl has no wall seconds: ${line}`,
        );
      }
      return {
        file: entry.file,
        cpu: entry.cpu * 1000,
        wall: entry.wall * 1000,
      };
    });
}

/**
 * The machines for the tasks. A task with no measurement does the average
 * work of the measured ones, and when nothing was measured, the work that
 * takes the target on a machine of its own.
 */
export function plan(
  tasks: readonly Task[],
  works: ReadonlyMap<string, Measure>,
  options: Options,
): Machine[] {
  if (tasks.length === 0) {
    return [];
  }
  const known = [...works.values()];
  const average =
    known.length === 0
      ? options.target * starts(options.cpus)
      : known.reduce((sum, { work }) => sum + work, 0) / known.length;
  const weighed = tasks
    .map((task): Weighed => ({
      task,
      ...(works.get(task.project) ?? { work: Math.round(average) }),
    }))
    .toSorted(
      (a, b) =>
        floor(b, options.cpus) - floor(a, options.cpus) ||
        a.task.project.localeCompare(b.task.project),
    );

  // A piece size cuts each node --test task whose floor is longer into the
  // fewest shards that keep their floors within that size. The sizes at which
  // some task takes one shard more give every distinct cut.
  const sizes = new Set([
    options.target,
    ...weighed.flatMap((entry) =>
      Array.from({ length: options.machines }, (_, index) =>
        Math.ceil(floor(entry, options.cpus) / (index + 1)),
      ),
    ),
  ]);
  const candidates = [...sizes]
    .toSorted((a, b) => a - b)
    .flatMap((size) => {
      const split = cut(weighed, size, options);
      const fewest = split.shards.length + (split.whole.length > 0 ? 1 : 0);
      return Array.from(
        { length: Math.max(0, options.machines - fewest + 1) },
        (_, n) => {
          const machines = deal(split, fewest + n, options);
          return {
            machines,
            shards: split.shards.length,
            longest: Math.max(...machines.map(({ duration }) => duration)),
          };
        },
      );
    });
  if (candidates.length === 0) {
    throw new Error(
      `No split of ${weighed.length} tasks fits ${options.machines} machines`,
    );
  }

  const within = candidates.filter(({ longest }) => longest <= options.target);
  const [best] =
    within.length > 0
      ? within.toSorted(
          (a, b) =>
            a.machines.length - b.machines.length ||
            a.shards - b.shards ||
            a.longest - b.longest,
        )
      : candidates.toSorted(
          (a, b) =>
            a.longest - b.longest ||
            a.machines.length - b.machines.length ||
            a.shards - b.shards,
        );
  return best!.machines;
}

function cut(weighed: readonly Weighed[], size: number, options: Options) {
  const { machines, cpus } = options;
  const long = (entry: Weighed) =>
    entry.task.runner.kind !== 'other' && floor(entry, cpus) > size;
  return {
    shards: weighed.filter(long).flatMap((entry): Machine[] => {
      const { task, files: fileTimes } = entry;
      const count = Math.min(Math.ceil(floor(entry, cpus) / size), machines);
      if (
        task.runner.kind === 'selection' &&
        task.runner.files.length > 0 &&
        fileTimes !== undefined &&
        fileTimes.size > 0
      ) {
        return pieces(task.runner.files, fileTimes, count).map(
          ({ files, work, cpu }) => ({
            kind: 'files',
            project: task.project,
            files: files.toSorted(),
            duration: floor({ work, cpu }, cpus) + building([task], options),
          }),
        );
      }
      return Array.from({ length: count }, (_, index) => ({
        kind: 'shard',
        project: task.project,
        shard: `${index + 1}/${count}`,
        duration: floor(entry, cpus) / count + building([task], options),
      }));
    }),
    whole: weighed.filter((entry) => !long(entry)),
  };
}

// The files dealt into `count` pieces, no more than the files: longest first,
// each to the piece of the least wall time so far. A file with no measure
// takes the average of the measured ones.
function pieces(
  files: readonly string[],
  measured: ReadonlyMap<string, FileTime>,
  count: number,
) {
  const known = [...measured.values()];
  const average = {
    wall: known.reduce((sum, { wall }) => sum + wall, 0) / known.length,
    cpu: known.reduce((sum, { cpu }) => sum + cpu, 0) / known.length,
  };
  const bins = Array.from(
    { length: Math.min(count, files.length) },
    (): { files: string[]; work: number; cpu: number } => ({
      files: [],
      work: 0,
      cpu: 0,
    }),
  );
  const timed = files
    .map((file) => ({ file, ...(measured.get(file) ?? average) }))
    .toSorted((a, b) => b.wall - a.wall || a.file.localeCompare(b.file));
  for (const { file, wall, cpu } of timed) {
    const least = bins.reduce((best, bin) =>
      bin.work < best.work ? bin : best,
    );
    least.files.push(file);
    least.work += wall;
    least.cpu += cpu;
  }
  return bins;
}

// Longest first, each task to the machine that it lengthens least.
function deal(
  { shards, whole }: ReturnType<typeof cut>,
  machines: number,
  options: Options,
): Machine[] {
  const bins = Array.from(
    { length: machines - shards.length },
    (): Weighed[] => [],
  );
  for (const entry of whole) {
    const after = bins.map((bin) => time([...bin, entry], options));
    bins[after.indexOf(Math.min(...after))]!.push(entry);
  }
  return [
    ...shards,
    ...bins
      .filter((bin) => bin.length > 0)
      .map((bin): Machine => ({
        kind: 'tasks',
        tasks: bin,
        duration: time(bin, options),
      })),
  ];
}

function time(bin: readonly Weighed[], options: Options) {
  const { cpus } = options;
  const alone = bin.filter(({ task }) => task.alone);
  const shared = bin.filter(({ task }) => !task.alone);
  return (
    building(
      bin.map(({ task }) => task),
      options,
    ) +
    alone.reduce((sum, entry) => sum + floor(entry, cpus), 0) +
    Math.max(
      0,
      ...shared.map((entry) => floor(entry, cpus)),
      shared.reduce((sum, { work }) => sum + work, 0) / cpus,
      shared.reduce((sum, { cpu = 0 }) => sum + cpu, 0) / cpus,
    )
  );
}

/**
 * The time that a machine of the tasks takes to run the tasks they depend on,
 * each once: none when the cache gives them.
 */
export function building(
  tasks: readonly Task[],
  { builds, cpus }: Options,
): number {
  if (builds.from === 'cache') {
    return 0;
  }
  const times = [
    ...new Set(tasks.flatMap(({ dependencies }) => dependencies)),
  ].map((id) => builds.times.get(id) ?? 0);
  return Math.max(
    0,
    ...times,
    times.reduce((sum, time) => sum + time, 0) / cpus,
  );
}

// The time of a task on a machine of its own: its work with every file it can
// start running at once, or its CPU over every CPU of the machine.
function floor({ work, cpu = 0 }: Measure, cpus: number) {
  return Math.max(work / starts(cpus), cpu / cpus);
}

// The files that one `node --test` starts at once: Node's default test
// concurrency, os.availableParallelism() - 1 and at least 1.
function starts(cpus: number) {
  return Math.max(1, cpus - 1);
}
