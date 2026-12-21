// Deals the affected test tasks to machines by the work of their tests.
//
// Every test file of a machine runs on one of its `cpus` permits, however many
// Nx tasks run at once (packages/nx ADR 0030), so the tasks of a machine share
// its CPUs. A task's measure is its work: the time of its test files, added
// up. A machine takes its work over `cpus`, but no less than the floor of each
// task, its work over `cpus - 1`: one `node --test` starts at most
// os.availableParallelism() - 1 files at once. A task with `parallelism:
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

interface Weighed {
  readonly task: Task;
  /** The time of its test files, added up, in milliseconds. */
  readonly work: number;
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
 * The Nx profiles of a run's machines, and their JUnit reports by the root of
 * their project: one for each machine that ran it.
 */
export interface Run {
  readonly events: readonly TraceEvent[];
  readonly reports: ReadonlyMap<string, readonly string[]>;
}

/** The Nx statuses of a task that ran or restored its report. */
const reported = new Set([
  'success',
  'local-cache',
  'local-cache-kept-existing',
  'remote-cache',
]);

/**
 * The work of each project's test task, in milliseconds, from the newest run
 * that has its reports. A result from the cache counts: Nx restores the report
 * of the run that made it, with that run's times, and only CI on main writes
 * the remote cache. A task that failed or was skipped does not. The reports of
 * its shards add up.
 */
export function measured(
  runs: readonly Run[],
  target: string,
  roots: ReadonlyMap<string, string>,
): Map<string, number> {
  const newestFirst = runs.toSorted(
    (a, b) => newest(b.events) - newest(a.events),
  );
  const works = new Map<string, number>();
  for (const { events, reports } of newestFirst) {
    const byProject = Map.groupBy(
      events.filter(
        (event) => event.ph === 'X' && event.args?.target?.target === target,
      ),
      (event) => event.args?.target?.project ?? '',
    );
    for (const [project, tasks] of byProject) {
      const xml = reports.get(roots.get(project) ?? '') ?? [];
      if (
        !works.has(project) &&
        xml.length > 0 &&
        tasks.every((event) => reported.has(event.args?.status ?? ''))
      ) {
        works.set(
          project,
          xml.reduce((sum, report) => sum + work(report), 0),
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

function work(report: string) {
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

/**
 * The machines for the tasks. A task with no measurement does the average
 * work of the measured ones, and when nothing was measured, the work that
 * takes the target on a machine of its own.
 */
export function plan(
  tasks: readonly Task[],
  works: ReadonlyMap<string, number>,
  options: Options,
): Machine[] {
  if (tasks.length === 0) {
    return [];
  }
  const known = [...works.values()];
  const average =
    known.length === 0
      ? options.target * starts(options.cpus)
      : known.reduce((sum, work) => sum + work, 0) / known.length;
  const weighed = tasks
    .map((task) => ({
      task,
      work: Math.round(works.get(task.project) ?? average),
    }))
    .toSorted(
      (a, b) => b.work - a.work || a.task.project.localeCompare(b.task.project),
    );

  // A piece size cuts each node --test task whose floor is longer into the
  // fewest shards that keep their floors within that size. The sizes at which
  // some task takes one shard more give every distinct cut.
  const sizes = new Set([
    options.target,
    ...weighed.flatMap(({ work }) =>
      Array.from({ length: options.machines }, (_, index) =>
        Math.ceil(floor(work, options.cpus) / (index + 1)),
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
    entry.task.shardable && floor(entry.work, cpus) > size;
  return {
    shards: weighed.filter(long).flatMap(({ task, work }) => {
      const count = Math.min(Math.ceil(floor(work, cpus) / size), machines);
      return Array.from({ length: count }, (_, index): Machine => ({
        kind: 'shard',
        project: task.project,
        shard: `${index + 1}/${count}`,
        duration: floor(work, cpus) / count,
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
    alone.reduce((sum, { work }) => sum + floor(work, cpus), 0) +
    Math.max(
      0,
      ...shared.map(({ work }) => floor(work, cpus)),
      shared.reduce((sum, { work }) => sum + work, 0) / cpus,
    )
  );
}

// The time of a task's work with every file it can start running at once.
function floor(work: number, cpus: number) {
  return work / starts(cpus);
}

// The files that one `node --test` starts at once: Node's default test
// concurrency, os.availableParallelism() - 1 and at least 1.
function starts(cpus: number) {
  return Math.max(1, cpus - 1);
}
