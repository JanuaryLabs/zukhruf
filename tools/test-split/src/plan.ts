// Deals the test tasks of a CI run to machines by the times of their test
// files, which the runner of @zukhruf/nx/test measures.
//
// The test files of a machine share its `cpus` permits (packages/nx ADR 0030),
// so its tasks take the longest of their wall time over `cpus`, their CPU time
// over `cpus`, and the time of each task alone. CPU time counts beside wall
// time because a test can start processes that use more than its one permit.
// The span of a task in Nx is no measure: it depends on what ran beside it.
//
// This file and main.ts run from a download with no node_modules: import only
// Node's own modules.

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
 * What runs the tests of a task: the runner of @zukhruf/nx/test, which can be
 * given some of its files, by their paths from the project root, or one that
 * only runs them all.
 */
export type Runner =
  | { readonly kind: 'whole' }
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
  /** The time that one machine should take, in milliseconds. */
  readonly target: number;
  /** The part of it that a machine takes before its tests. */
  readonly setup: number;
  /** The most machines a plan takes. */
  readonly machines: number;
  /** The CPUs of a test machine: the permits of its test files. */
  readonly cpus: number;
  readonly builds: Builds;
}

/** A machine of the plan; `duration` leaves out its setup. */
export type Machine =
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

/** The time of one test file or of several added up, in milliseconds. */
export interface Time {
  /** The wall time of its process less its wait for a permit. */
  readonly wall: number;
  /** The CPU time of its process, of the processes that it waited for and of the containers that it had for itself. */
  readonly cpu: number;
}

export interface TimedFile extends Time {
  readonly file: string;
}

/** The time of each measured test file of each project. */
export type Times = ReadonlyMap<string, ReadonlyMap<string, Time>>;

type Weighed = Time & { readonly task: Task } & (
    | { readonly kind: 'whole' }
    | { readonly kind: 'files'; readonly files: readonly TimedFile[] }
  );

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

/** What the machines of an earlier run left. */
export interface Run {
  readonly events: readonly TraceEvent[];
  /** The measured test files by the root of their project. */
  readonly files: ReadonlyMap<string, readonly TimedFile[]>;
  /** The setup time of each machine that wrote it, in milliseconds. */
  readonly setups: readonly number[];
}

/** The Nx statuses of a task that ran or restored its report. */
const reported = new Set([
  'success',
  'local-cache',
  'local-cache-kept-existing',
  'remote-cache',
]);

export function newestFirst(runs: readonly Run[]): Run[] {
  const newest = ({ events }: Run) => Math.max(...events.map(({ ts }) => ts));
  return runs.toSorted((a, b) => newest(b) - newest(a));
}

/**
 * The time of each test file of each project from the newest run that measured
 * that file: a machine that was cut leaves no reports, so the files it ran take
 * their times from an older run. A result from the cache counts, as Nx restores
 * the report of the run that made it; a task that failed or was skipped on any
 * machine of a run gives none of that run's times.
 */
export function measured(
  runs: readonly Run[],
  target: string,
  roots: ReadonlyMap<string, string>,
): Times {
  const times = new Map<string, Map<string, Time>>();
  for (const { events, files } of runs) {
    const byProject = Map.groupBy(
      events.filter(
        (event) => event.ph === 'X' && event.args?.target?.target === target,
      ),
      (event) => event.args?.target?.project ?? '',
    );
    for (const [project, tasks] of byProject) {
      const timed = files.get(roots.get(project) ?? '') ?? [];
      if (
        timed.length === 0 ||
        !tasks.every((event) => reported.has(event.args?.status ?? ''))
      ) {
        continue;
      }
      const known = times.get(project) ?? new Map<string, Time>();
      for (const [file, parts] of Map.groupBy(timed, ({ file }) => file)) {
        if (!known.has(file)) {
          known.set(file, total(parts));
        }
      }
      times.set(project, known);
    }
  }
  return times;
}

/**
 * The time of each task of `ids` in the newest run that ran it, the longest
 * of its machines: a task restored from the cache has no time of its build.
 */
export function built(
  runs: readonly Run[],
  ids: ReadonlySet<string>,
): Map<string, number> {
  const times = new Map<string, number>();
  for (const { events } of runs) {
    const ran = Map.groupBy(
      events.filter(
        (event) => event.ph === 'X' && event.args?.status === 'success',
      ),
      ({ args }) =>
        args?.target === undefined
          ? ''
          : `${args.target.project}:${args.target.target}`,
    );
    for (const [id, tasks] of ran) {
      if (ids.has(id) && !times.has(id)) {
        times.set(id, Math.max(...tasks.map(({ dur = 0 }) => dur / 1000)));
      }
    }
  }
  return times;
}

/** The machines for the tasks. */
export function plan(
  tasks: readonly Task[],
  times: Times,
  options: Options,
): Machine[] {
  if (tasks.length === 0) {
    return [];
  }
  const known = times
    .values()
    .flatMap((files) => files.values())
    .toArray();
  return known.length === 0
    ? byCount(tasks, options)
    : byTime(tasks, times, average(known), options);
}

// The fewest machines that keep each within the target, or, when no plan
// within the cap does, the plan whose longest machine is the shortest.
function byTime(
  tasks: readonly Task[],
  times: Times,
  unmeasured: Time,
  options: Options,
): Machine[] {
  const left = testTime(options);
  const alone = (left || options.target) * starts(options.cpus);
  const weighed = tasks.map((task): Weighed => {
    const measured = times.get(task.project);
    if (task.runner.kind === 'whole') {
      const time =
        measured === undefined
          ? { wall: alone, cpu: alone }
          : total([...measured.values()]);
      return { kind: 'whole', task, ...time };
    }
    const files = task.runner.files.map((file) => ({
      file,
      ...(measured?.get(file) ?? unmeasured),
    }));
    return { kind: 'files', task, files, ...total(files) };
  });
  const all = candidates(weighed, options);
  const within = all.filter(({ longest }) => longest <= left);
  return first(
    within.length > 0
      ? within.toSorted(
          (a, b) =>
            a.machines.length - b.machines.length ||
            a.pieces - b.pieces ||
            a.longest - b.longest,
        )
      : all.toSorted(
          (a, b) =>
            a.longest - b.longest ||
            a.machines.length - b.machines.length ||
            a.pieces - b.pieces,
        ),
  );
}

// With no measure at all, every file weighs the same and the plan takes as many
// machines as it may. A task that cannot be cut weighs one machine's even share
// of the files. One CPU and no builds make a machine's time its count of files,
// and a whole number of milliseconds keeps equal counts equal.
function byCount(tasks: readonly Task[], options: Options): Machine[] {
  const count = tasks.reduce(
    (sum, { runner }) =>
      sum + (runner.kind === 'selection' ? runner.files.length : 0),
    0,
  );
  const share = options.target;
  const each = Math.ceil((share * options.machines) / count);
  const weighed = tasks.map((task): Weighed => {
    if (task.runner.kind === 'whole') {
      return { kind: 'whole', task, wall: share, cpu: share };
    }
    const files = task.runner.files.map((file) => ({
      file,
      wall: each,
      cpu: each,
    }));
    return { kind: 'files', task, files, ...total(files) };
  });
  return first(
    candidates(weighed, {
      ...options,
      cpus: 1,
      builds: { from: 'cache' },
    }).toSorted(
      (a, b) => a.longest - b.longest || b.machines.length - a.machines.length,
    ),
  );
}

interface Candidate {
  readonly machines: Machine[];
  readonly pieces: number;
  readonly longest: number;
}

function first([best]: readonly Candidate[]): Machine[] {
  if (best === undefined) {
    throw new Error('No plan fits the machines');
  }
  return best.machines;
}

// A piece size cuts each task that is longer into the fewest pieces that keep
// within that size. The sizes at which some task takes one piece more give
// every distinct cut.
function candidates(
  weighed: readonly Weighed[],
  options: Options,
): Candidate[] {
  const longestFirst = weighed.toSorted(
    (a, b) =>
      floor(b, options.cpus) - floor(a, options.cpus) ||
      a.task.project.localeCompare(b.task.project),
  );
  const sizes = new Set([
    testTime(options),
    ...longestFirst.flatMap((entry) =>
      Array.from({ length: options.machines }, (_, index) =>
        Math.ceil(floor(entry, options.cpus) / (index + 1)),
      ),
    ),
  ]);
  return [...sizes]
    .toSorted((a, b) => a - b)
    .flatMap((size) => {
      const split = cut(longestFirst, size, options);
      const fewest = split.pieces.length + (split.whole.length > 0 ? 1 : 0);
      return Array.from(
        { length: Math.max(0, options.machines - fewest + 1) },
        (_, n) => {
          const machines = deal(split, fewest + n, options);
          return {
            machines,
            pieces: split.pieces.length,
            longest: Math.max(...machines.map(({ duration }) => duration)),
          };
        },
      );
    });
}

// Each piece takes a machine of its own: one nx command cannot give the files
// to one task only.
function cut(weighed: readonly Weighed[], size: number, options: Options) {
  const { machines, cpus } = options;
  const pieces: Machine[] = [];
  const whole: Weighed[] = [];
  for (const entry of weighed) {
    const alone = floor(entry, cpus);
    if (entry.kind === 'whole' || alone <= size) {
      whole.push(entry);
      continue;
    }
    const count = Math.min(Math.ceil(alone / size), machines);
    for (const files of dealFiles(entry.files, count)) {
      pieces.push({
        kind: 'files',
        project: entry.task.project,
        files: files.map(({ file }) => file).toSorted(),
        duration: floor(total(files), cpus) + building([entry.task], options),
      });
    }
  }
  return { pieces, whole };
}

// Longest first, each to the piece of the least wall time so far.
function dealFiles(files: readonly TimedFile[], count: number) {
  const bins = Array.from(
    { length: Math.min(count, files.length) },
    (): { files: TimedFile[]; wall: number } => ({ files: [], wall: 0 }),
  );
  for (const file of files.toSorted(
    (a, b) => b.wall - a.wall || a.file.localeCompare(b.file),
  )) {
    const least = bins.reduce((best, bin) =>
      bin.wall < best.wall ? bin : best,
    );
    least.files.push(file);
    least.wall += file.wall;
  }
  return bins.map((bin) => bin.files);
}

// Longest first, each task to the machine that it lengthens least.
function deal(
  { pieces, whole }: ReturnType<typeof cut>,
  machines: number,
  options: Options,
): Machine[] {
  const bins = Array.from(
    { length: machines - pieces.length },
    (): Weighed[] => [],
  );
  for (const entry of whole) {
    const least = bins
      .map((bin) => ({ bin, after: time([...bin, entry], options) }))
      .reduce((best, next) => (next.after < best.after ? next : best));
    least.bin.push(entry);
  }
  return [
    ...pieces,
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
  const { wall, cpu } = total(shared);
  return (
    building(
      bin.map(({ task }) => task),
      options,
    ) +
    alone.reduce((sum, entry) => sum + floor(entry, cpus), 0) +
    Math.max(
      0,
      ...shared.map((entry) => floor(entry, cpus)),
      wall / cpus,
      cpu / cpus,
    )
  );
}

/**
 * The time that a machine of the tasks takes to run the tasks they depend on,
 * each once: none when the cache gives them. Nx runs them side by side, but
 * the tests that need one wait for it, so they take at least the longest.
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

function testTime({ target, setup }: Options) {
  return Math.max(0, target - setup);
}

function total(times: readonly Time[]): Time {
  return {
    wall: times.reduce((sum, { wall }) => sum + wall, 0),
    cpu: times.reduce((sum, { cpu }) => sum + cpu, 0),
  };
}

function average(times: readonly Time[]): Time {
  const { wall, cpu } = total(times);
  return { wall: wall / times.length, cpu: cpu / times.length };
}

// The time of a task on a machine of its own: its wall time with every file it
// can start running at once, or its CPU time over every CPU of the machine.
function floor({ wall, cpu }: Time, cpus: number) {
  return Math.max(wall / starts(cpus), cpu / cpus);
}

// The files that one `node --test` starts at once: Node's default test
// concurrency, os.availableParallelism() - 1 and at least 1.
function starts(cpus: number) {
  return Math.max(1, cpus - 1);
}
