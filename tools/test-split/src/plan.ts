// Deals the affected test tasks to machines by the work of their tests.
//
// Every test file of a machine runs on one of its `cpus` permits, however many
// Nx tasks run at once (packages/nx ADR 0030), so the tasks of a machine share
// its CPUs. A task has two measures. Its work is the time of its test files,
// added up. Its CPU is the CPU time of its test files' processes and of every
// process their tests started, which the runner of @zukhruf/nx/test writes on
// Linux: a test that starts git, npm or an Nx build takes CPUs beyond its
// file's permit, and on 2026-12-21 the machines of such projects ran about
// twice as long as their work planned (#9503). A machine takes the longest of
// its work over `cpus`, its CPU over `cpus`, and the floor of each task: its
// work over `cpus - 1`, as one `node --test` starts at most
// os.availableParallelism() - 1 files at once, or its CPU over `cpus`. A task
// with no CPU measure counts by its work alone. A task with `parallelism:
// false` runs with no other task beside it, so it adds its floor. The wall
// time of a task is no measure: it depends on the tasks that ran beside it.
//
// A task whose floor is longer than the target, whose target is `node --test`,
// is split with `--test-shard=i/k` into k pieces, each on a machine of its own:
// one nx command cannot give a flag to one task only. The plan takes the
// fewest machines that keep each within the target. When no plan within the
// cap does, it takes the one whose longest machine is the shortest, so that
// the machines finish together.
import { XMLParser } from 'fast-xml-parser';

export interface Task {
  readonly project: string;
  /** Nx runs it with no other task beside it (`parallelism: false`). */
  readonly alone: boolean;
  /** Its target runs `node --test`, which takes `--test-shard`. */
  readonly shardable: boolean;
}

export interface Options {
  /** The test time that one machine should take, in milliseconds. */
  readonly target: number;
  /** The most machines a plan takes. */
  readonly machines: number;
  /** The CPUs of a test machine: the permits of its test files. */
  readonly cpus: number;
}

export type Machine =
  | {
      readonly kind: 'shard';
      readonly project: string;
      readonly shard: string;
      readonly duration: number;
    }
  | {
      readonly kind: 'tasks';
      readonly tasks: readonly Weighed[];
      readonly duration: number;
    };

/** What the tests of a project took in a run, in milliseconds. */
export interface Measure {
  /** The time of its test files, added up. */
  readonly work: number;
  /**
   * The CPU time of its test files' processes and of the processes they
   * waited for, added up; none when a report of the run came without it.
   */
  readonly cpu?: number;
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
 * add up, and its CPU counts only when every one of them has it.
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
        const work = kept.reduce((sum, { xml }) => sum + fileTime(xml), 0);
        const cpuLines = kept.flatMap(({ cpu }) =>
          cpu === undefined ? [] : [cpu],
        );
        works.set(
          project,
          cpuLines.length === kept.length
            ? {
                work,
                cpu: cpuLines.reduce((sum, lines) => sum + cpuTime(lines), 0),
              }
            : { work },
        );
      }
    }
  }
  return works;
}

function newest(events: readonly TraceEvent[]) {
  return Math.max(...events.map((event) => event.ts));
}

// The <testsuite> elements of the top level of a report of `node --test`. The
// preload of @zukhruf/nx/test puts each synchronous batch of a file's
// top-level tests in a suite (packages/nx ADR 0026), and the batches of a file
// run one after another, so they add up to the time of its files.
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

function fileTime(report: string) {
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
// for each test file: `{"file": <path>, "cpu": <seconds>}`.
function cpuTime(lines: string) {
  return lines
    .split('\n')
    .filter((line) => line.trim() !== '')
    .reduce((sum, line) => {
      const entry: unknown = JSON.parse(line);
      if (
        typeof entry !== 'object' ||
        entry === null ||
        !('cpu' in entry) ||
        typeof entry.cpu !== 'number' ||
        !Number.isFinite(entry.cpu)
      ) {
        throw new Error(`A line of test-cpu.jsonl has no CPU seconds: ${line}`);
      }
      return sum + entry.cpu * 1000;
    }, 0);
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
          const machines = deal(split, fewest + n, options.cpus);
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

function cut(
  weighed: readonly Weighed[],
  size: number,
  { machines, cpus }: Options,
) {
  const long = (entry: Weighed) =>
    entry.task.shardable && floor(entry, cpus) > size;
  return {
    shards: weighed.filter(long).flatMap((entry) => {
      const count = Math.min(Math.ceil(floor(entry, cpus) / size), machines);
      return Array.from({ length: count }, (_, index): Machine => ({
        kind: 'shard',
        project: entry.task.project,
        shard: `${index + 1}/${count}`,
        duration: floor(entry, cpus) / count,
      }));
    }),
    whole: weighed.filter((entry) => !long(entry)),
  };
}

// Longest first, each task to the machine that it lengthens least.
function deal(
  { shards, whole }: ReturnType<typeof cut>,
  machines: number,
  cpus: number,
): Machine[] {
  const bins = Array.from(
    { length: machines - shards.length },
    (): Weighed[] => [],
  );
  for (const entry of whole) {
    const after = bins.map((bin) => time([...bin, entry], cpus));
    bins[after.indexOf(Math.min(...after))]!.push(entry);
  }
  return [
    ...shards,
    ...bins
      .filter((bin) => bin.length > 0)
      .map((bin): Machine => ({
        kind: 'tasks',
        tasks: bin,
        duration: time(bin, cpus),
      })),
  ];
}

function time(bin: readonly Weighed[], cpus: number) {
  const alone = bin.filter(({ task }) => task.alone);
  const shared = bin.filter(({ task }) => !task.alone);
  return (
    alone.reduce((sum, entry) => sum + floor(entry, cpus), 0) +
    Math.max(
      0,
      ...shared.map((entry) => floor(entry, cpus)),
      shared.reduce((sum, { work }) => sum + work, 0) / cpus,
      shared.reduce((sum, { cpu = 0 }) => sum + cpu, 0) / cpus,
    )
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
