// The test target of `@zukhruf/nx/test` runs this in the project root:
// `node run.js --test <flags> --selection=<glob>… <forwarded words>`. A
// forwarded word that names test files narrows the run, as
// `nx test <project> -- <file>` does with `@nx/jest` and `@nx/vite`, and then
// the selection goes. The files, the named ones or else the selection, come
// after every other word, because Node reads a flag after a file as a file
// pattern and drops it with exit code 0 when another pattern matches (ADR
// 0004). The other words keep their order, so a value stays after its flag.
// The tests of a file run at the same time (ADR 0026). The files of a run
// start as Node's default allows, os.availableParallelism() - 1 at once, and
// the process of each file then waits for a permit of the machine, which this
// process lends it: at most os.availableParallelism() test files run at once
// across every run of the machine (ADR 0030, #6828). Each run limits only
// itself, and Nx runs several runs: on 2026-12-01 every file at once crashed a
// 14-core Mac (a watchdog reset) and starved CI's 4-CPU runners.
//
// With `--failed-first=<file>`, a run after a red run first runs only the
// tests that did not pass in it, through Node's `--test-rerun-failures` on a
// copy of that file. Pass or fail, a second run then runs every test that did
// not pass in the first: the state only orders, so every selected test runs
// and the second run's summary and JUnit report hold each test's own result
// (#9098). Its state holds only the tests, not the suites, that passed in the
// first run: Node skips every test of a suite that passed, and the preload
// puts each test in a suite (ADR 0026). A green run deletes the file, so the
// run after it is one run of every test (ADR 0027).
//
// With ZUKHRUF_TEST_CPU_REPORT set, a run on Linux writes the CPU and wall
// seconds of each test file to test-cpu.jsonl in the project root. It is
// opt-in, as a reporter of node --test is: zukhruf's CI planner reads it, and
// a repo that does not ask gets no new file.
import { on } from 'node:events';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { availableParallelism, tmpdir, userInfo } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

import { Mutex, Semaphore } from '@zukhruf/mutex';
import { SocketStore } from '@zukhruf/mutex/socket';
import { PipeEndpoint } from '@zukhruf/pipes';
import { Command, type End } from '@zukhruf/process';

import { runWords } from '../test-file.ts';

// A URL, since Node reads a Windows path in `--import` as a URL scheme.
const concurrentTests = pathToFileURL(
  join(import.meta.dirname, `concurrent-tests${extname(import.meta.filename)}`),
).href;

// The words are Node's own flags with the markers of the target among them,
// which parseArgs cannot read without a definition of each flag of Node.
const stateMarker = '--failed-first=';
const { others: flags, files } = runWords(process.argv.slice(2));
const state = flags
  .findLast((word) => word.startsWith(stateMarker))
  ?.slice(stateMarker.length);
const others = flags.filter((word) => !word.startsWith(stateMarker));

// One entry of Node's rerun state: a test or a suite that passed, keyed by
// its file, line and column (doc/api/test.md, "Rerunning failed tests").
interface Passed {
  readonly passed_on_attempt: number;
  readonly children: readonly unknown[];
}
type Attempt = Readonly<Record<string, Passed>>;

const isPassed = (entry: unknown): entry is Passed =>
  typeof entry === 'object' &&
  entry !== null &&
  'passed_on_attempt' in entry &&
  typeof entry.passed_on_attempt === 'number' &&
  'children' in entry &&
  Array.isArray(entry.children);

const isAttempt = (value: unknown): value is Attempt =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every(isPassed);

// Each attempt that Node writes holds every pass so far, so the last one is
// the whole state. A file that is missing, or that is not a state Node wrote,
// is no state: the run then runs every test.
async function lastAttempt(
  file: string,
): Promise<{ attempt: Attempt; index: number } | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(value)) return undefined;
    const attempt: unknown = value.at(-1);
    return isAttempt(attempt)
      ? { attempt, index: value.length - 1 }
      : undefined;
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
    ) {
      return undefined;
    }
    throw error;
  }
}

const asFirstAttempt = (entries: [string, Passed][]) => [
  Object.fromEntries(
    entries.map(([key, passed]) => [key, { ...passed, passed_on_attempt: 0 }]),
  ),
];

// node --test reads no stdin. On POSIX the test process starts in its own
// session (process ADR 0004), so the Ctrl-C of a terminal reaches only this
// process, which passes it on, as it passes on SIGTERM and SIGHUP (process
// ADR 0011). It passes each on to the group, as a terminal does, so a program
// that a test started ends too.
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
// The cores that test files used on this machine: the CPU seconds of a file,
// those of its processes and containers among them, over its wall seconds. A
// busy machine gives a file only its share, so beside others it shows less than
// it needs: one file showed 7 cores beside others and 22 alone. A machine with
// another count of CPUs measures again, because a file takes what is there: one
// took 22 of 32 CPUs, and 3.6 of 4 (#11103).
interface FileCores {
  readonly cpus: number;
  /** Of the last run beside other files. */
  readonly shared: Readonly<Record<string, number>>;
  /** Of a run that held every permit. */
  readonly alone: Readonly<Record<string, number>>;
}

const isCores = (value: unknown): value is Record<string, number> =>
  typeof value === 'object' &&
  value !== null &&
  Object.values(value).every((cores) => typeof cores === 'number');

const isFileCores = (value: unknown): value is FileCores =>
  typeof value === 'object' &&
  value !== null &&
  'cpus' in value &&
  value.cpus === availableParallelism() &&
  'shared' in value &&
  isCores(value.shared) &&
  'alone' in value &&
  isCores(value.alone);

const noCores: FileCores = {
  cpus: availableParallelism(),
  shared: {},
  alone: {},
};

const coresFile =
  state === undefined ? undefined : resolve(dirname(state), 'cores.json');

async function lastCores(): Promise<FileCores> {
  if (coresFile === undefined) return noCores;
  try {
    const value: unknown = JSON.parse(await readFile(coresFile, 'utf8'));
    return isFileCores(value) ? value : noCores;
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
    ) {
      return noCores;
    }
    throw error;
  }
}

// A run that the runner passed a signal on to ends the runner's work: no
// second run starts after it.
const interrupted = new AbortController();

// A test file's process connects to the pipe of its run and waits for one
// byte before its tests load, so no test timer runs while it waits (ADR 0030).
// The run takes a permit of the machine for the connection and gives it back
// when the connection closes, which the kernel does when the test file's
// process ends, however it ends. The runs of the machine share the permits
// through a SocketStore, and a runner is its candidate, not a test file:
// a test can block its event loop, and a leader that is silent for longer
// than its lease is ended by a follower (mutex ADR 0031).
const holder = 'ZUKHRUF_TEST_PERMIT_HOLDER';

// Node refuses a random order beside a rerun state (ERR_INVALID_ARG_VALUE,
// v26.13.1), so a run in a random order runs every test once, and the state
// waits for the next run.
const randomized = others.some((word) =>
  /^--test-random(?:ize|-seed)(?:=|$)/.test(word),
);
// The state of a red run before this one, which this run then begins with.
const previous =
  state === undefined || randomized ? undefined : await lastAttempt(state);

// Whether this run keeps the cores of its files. A part of a file says nothing
// about the whole file, a run that begins with the tests that failed runs its
// files in two parts, and a run on the permit of another test file shares the
// cores of that file.
const remembers =
  process.platform === 'linux' &&
  state !== undefined &&
  !randomized &&
  previous === undefined &&
  process.env[holder] === undefined &&
  !others.some((word) =>
    /^--(?:test-(?:name-pattern|skip-pattern|only)|experimental-test-tag-filter)(?:=|$)/.test(
      word,
    ),
  );

// The permits that this run lent to each file.
const lent = new Map<string, number>();

// A file that uses many cores takes as many permits, so that the files beside
// it get the cores that their permits stand for. One that looks heavy and never
// ran alone takes every permit once, in a run that remembers it: only then does
// it show what it needs.
const HEAVY = 2;
function permitsFor(file: string, { shared, alone }: FileCores): number {
  const cpus = availableParallelism();
  const beside = shared[file] ?? 1;
  const needs = alone[file] ?? (beside >= HEAVY && remembers ? cpus : beside);
  return Math.min(cpus, Math.max(1, Math.round(needs)));
}

// The path that the preload of a test file sends first, as a line.
async function askedFor(socket: Socket, signal: AbortSignal): Promise<string> {
  const chunks: string[] = [];
  for await (const [chunk] of on(socket, 'data', { signal })) {
    chunks.push(String(chunk));
    const text = chunks.join('');
    if (text.endsWith('\n')) {
      // Nothing else comes, but the socket says that it closed only while it flows.
      socket.resume();
      return text.trimEnd();
    }
  }
  return '';
}

async function lend(
  semaphore: Semaphore,
  socket: Socket,
  cores: FileCores,
): Promise<void> {
  const closed = new AbortController();
  socket.once('close', () => closed.abort());
  // A test file that dies resets its connection; the close that follows the
  // error gives its permit back.
  socket.on('error', () => {});
  try {
    const file = await askedFor(socket, closed.signal);
    const weight = permitsFor(file, cores);
    lent.set(file, weight);
    await using _permits = await semaphore.acquire({
      signal: closed.signal,
      weight,
    });
    socket.write('+');
    if (!closed.signal.aborted) {
      await new Promise((resolve) =>
        closed.signal.addEventListener('abort', resolve, { once: true }),
      );
    }
  } catch (error) {
    if (closed.signal.aborted || socket.destroyed) return;
    throw error;
  }
}

async function lender(): Promise<AsyncDisposable & { path: string }> {
  await using stack = new AsyncDisposableStack();
  const cpus = availableParallelism();
  const store = stack.use(
    new SocketStore(join(tmpdir(), `zukhruf-tests-${userInfo().uid}`), {
      clock: globalThis,
    }),
  );
  // Every user of one name gives the same number of permits, so a process
  // that sees fewer CPUs, as in a container with a CPU limit, has its own.
  const semaphore = new Semaphore({
    mutex: new Mutex(store),
    name: `test-files-of-${cpus}-cpus`,
    permits: cpus,
  });
  const cores = await lastCores();
  const endpoint = new PipeEndpoint(`test-permits-${process.pid}`, {
    prefix: 'zukhruf-nx',
  });
  stack.use(
    await endpoint.listen((socket) => {
      lend(semaphore, socket, cores).catch((error: unknown) => {
        process.stderr.write(
          `The runner took no permit of the machine for a test file: ${inspect(error)}\n`,
        );
        socket.destroy();
      });
    }),
  );
  const owned = stack.move();
  return {
    path: endpoint.address.path,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

// A run that a test starts runs on the permit of that test's file: its files
// ask for none, so it lends none.
await using permits =
  process.env[holder] === undefined ? await lender() : undefined;

// The process of each test file adds the CPU time of itself, of the processes
// it waited for and of the containers whose fixture publishes it, and its wall
// time less its wait for a permit, to test-cpu.jsonl at its exit, one JSON line
// per file. zukhruf's CI planner weighs a project by it: a CI machine starts
// with no numbers, so a test file holds one permit there, but the containers and
// the git, npm and Nx processes that its tests start take more CPUs than that,
// and the times of its suites leave out the start-up of each file's process (ADR 0030,
// tools/test-split). Each pass starts the file empty, so it holds the last
// pass of the run. Off Linux there is no /proc/self/stat to read it from.
// A run that nobody asked for the report measures too, in a file that it
// removes, because its permits go by the cores of the last run.
const isReported = Boolean(process.env.ZUKHRUF_TEST_CPU_REPORT);
const measuredFile = isReported
  ? join(process.cwd(), 'test-cpu.jsonl')
  : coresFile === undefined
    ? undefined
    : `${coresFile}.${process.pid}.jsonl`;
const cpuFile = process.platform === 'linux' ? measuredFile : undefined;

interface Measured {
  readonly file: string;
  readonly cpu: number;
  readonly wall: number;
}

const isMeasured = (value: unknown): value is Measured =>
  typeof value === 'object' &&
  value !== null &&
  'file' in value &&
  typeof value.file === 'string' &&
  'cpu' in value &&
  typeof value.cpu === 'number' &&
  'wall' in value &&
  typeof value.wall === 'number';

// Keeps the cores of each file that this run ran, for the permits of the next.
// A file that fails can end early, so only a green run says what a file needs
// alone, and a red one that a file looks heavy beside others.
async function rememberCores(isGreen: boolean): Promise<void> {
  if (cpuFile === undefined || coresFile === undefined || !remembers) return;
  const lines = (await readFile(cpuFile, 'utf8')).split('\n').filter(Boolean);
  const last = await lastCores();
  const wasAlone = ({ file }: Measured) =>
    lent.get(file) === availableParallelism();
  const { alone = [], shared = [] } = Object.groupBy(
    lines.map((line): unknown => JSON.parse(line)).filter(isMeasured),
    (measured) => (wasAlone(measured) ? 'alone' : 'shared'),
  );
  const cores = (files: readonly Measured[]) =>
    Object.fromEntries<number>(
      files.map(({ file, cpu, wall }): [string, number] => [file, cpu / wall]),
    );
  const draft = `${coresFile}.${process.pid}`;
  await writeFile(
    draft,
    JSON.stringify({
      cpus: availableParallelism(),
      shared: { ...last.shared, ...cores(shared) },
      alone: { ...last.alone, ...(isGreen ? cores(alone) : {}) },
    } satisfies FileCores),
  );
  await rename(draft, coresFile);
}

async function nodeTest(rerun: readonly string[]): Promise<End> {
  if (cpuFile !== undefined) {
    await mkdir(dirname(cpuFile), { recursive: true });
    await writeFile(cpuFile, '');
  }
  const node = await new Command(
    process.execPath,
    [`--import=${concurrentTests}`, ...others, ...rerun, ...files],
    {
      env: {
        ...process.env,
        ...(permits === undefined
          ? {}
          : { ZUKHRUF_TEST_PERMIT_PIPE: permits.path }),
        ...(cpuFile === undefined ? {} : { ZUKHRUF_TEST_CPU: cpuFile }),
      },
      clock: globalThis,
    },
  ).start({ stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });
  const forward = (signal: NodeJS.Signals) => {
    interrupted.abort(signal);
    // On Windows the console gives a Ctrl-C to the test process too, and
    // node.signal() ends that process at once, before it can report.
    if (process.platform !== 'win32') node.signal(signal, { to: 'group' });
  };
  for (const signal of signals) process.on(signal, forward);
  try {
    return await node.ended;
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}

// A red run keeps its passes for the next run, as one attempt. A green run
// keeps none.
async function keep(end: End, file: string, kept: string): Promise<End> {
  if (end.exitCode === 0) {
    await rm(kept, { force: true });
  } else if (end.exitCode !== undefined) {
    const passes = await lastAttempt(file);
    if (passes !== undefined) {
      await writeFile(
        file,
        JSON.stringify(asFirstAttempt(Object.entries(passes.attempt))),
      );
      await rename(file, kept);
    }
  }
  return end;
}

// Each run reads and writes copies of its own beside the kept file, so two
// runs of one project at the same time change only the order of each other.
async function failedFirst(kept: string): Promise<End> {
  await mkdir(dirname(kept), { recursive: true });
  const first = `${kept}.${process.pid}.first`;
  const rest = `${kept}.${process.pid}.rest`;
  try {
    if (previous === undefined) {
      const end = await nodeTest([`--test-rerun-failures=${first}`]);
      if (end.exitCode !== undefined) await rememberCores(end.exitCode === 0);
      return await keep(end, first, kept);
    }
    await writeFile(
      first,
      JSON.stringify(asFirstAttempt(Object.entries(previous.attempt))),
    );
    process.stdout.write(
      'The tests that did not pass in the last run run first. Node lists every other test as passed on attempt 0 here: it runs next.\n',
    );
    const failed = await nodeTest([`--test-rerun-failures=${first}`]);
    if (interrupted.signal.aborted) return await keep(failed, first, kept);
    const ran = await lastAttempt(first);
    await writeFile(
      rest,
      JSON.stringify(
        asFirstAttempt(
          ran === undefined
            ? []
            : Object.entries(ran.attempt).filter(
                ([, passed]) =>
                  passed.passed_on_attempt === ran.index &&
                  passed.children.length === 0,
              ),
        ),
      ),
    );
    process.stdout.write(
      'Every test that did not pass above runs next, and its summary holds the result of every test of this run.\n',
    );
    // A test that failed first and passes in the second run still fails the
    // run.
    const end = await nodeTest([`--test-rerun-failures=${rest}`]);
    return await keep(end.exitCode === 0 ? failed : end, rest, kept);
  } finally {
    await rm(first, { force: true });
    await rm(rest, { force: true });
  }
}

const refused = others.find((word) =>
  /^--test-rerun-failures(?:=|$)/.test(word),
);
if (refused === undefined) {
  const end =
    state === undefined || randomized
      ? await nodeTest([])
      : await failedFirst(state);
  if (cpuFile !== undefined && !isReported) await rm(cpuFile, { force: true });
  if (end.signal === undefined) {
    process.exitCode = end.exitCode;
  } else {
    process.kill(process.pid, end.signal);
  }
} else {
  process.stderr.write(
    `The runner keeps the state of the tests that failed itself: give --failed-first=<file> in place of ${refused}. Node's own state keys a test by its line, so a test that you edit or move can take the pass of another test (ADR 0027).\n`,
  );
  process.exitCode = 2;
}
