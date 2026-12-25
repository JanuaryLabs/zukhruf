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
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { availableParallelism, tmpdir, userInfo } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

import { Mutex, Semaphore } from '@zukhruf/mutex';
import { SocketStore } from '@zukhruf/mutex/socket';
import { PipeEndpoint } from '@zukhruf/pipes';
import { Command, type End } from '@zukhruf/process';

import { testFile } from '../test-file.ts';

// A URL, since Node reads a Windows path in `--import` as a URL scheme.
const concurrentTests = pathToFileURL(
  join(import.meta.dirname, `concurrent-tests${extname(import.meta.filename)}`),
).href;

const selectionMarker = '--selection=';
const stateMarker = '--failed-first=';
const namesTestFile = (word: string) =>
  !word.startsWith('-') && testFile.test(word);

// The words are Node's own flags with the runner's two markers among them,
// which parseArgs cannot read without a definition of each flag of Node.
function runOf(words: readonly string[]) {
  const forwarded = words.filter(
    (word) =>
      !word.startsWith(selectionMarker) && !word.startsWith(stateMarker),
  );
  const selection = words
    .filter((word) => word.startsWith(selectionMarker))
    .map((word) => word.slice(selectionMarker.length));
  const named = forwarded.filter(namesTestFile);
  return {
    state: words
      .findLast((word) => word.startsWith(stateMarker))
      ?.slice(stateMarker.length),
    others: forwarded.filter((word) => !namesTestFile(word)),
    files: named.length > 0 ? named : selection,
  };
}

const { state, others, files } = runOf(process.argv.slice(2));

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
// ADR 0011).
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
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

async function lend(semaphore: Semaphore, socket: Socket): Promise<void> {
  const closed = new AbortController();
  socket.once('close', () => closed.abort());
  // A test file that dies resets its connection; the close that follows the
  // error gives its permit back.
  socket.on('error', () => {});
  try {
    await using _permit = await semaphore.acquire({ signal: closed.signal });
    socket.write('+');
    if (!closed.signal.aborted) {
      await new Promise((resolve) =>
        closed.signal.addEventListener('abort', resolve, { once: true }),
      );
    }
  } catch (error) {
    if (closed.signal.aborted) return;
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
  const endpoint = new PipeEndpoint(`test-permits-${process.pid}`, {
    prefix: 'zukhruf-nx',
  });
  stack.use(
    await endpoint.listen((socket) => {
      lend(semaphore, socket).catch((error: unknown) => {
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

// The process of each test file adds the CPU time of itself and of the
// processes it waited for, and its wall time less its wait for a permit, to
// test-cpu.jsonl at its exit, one JSON line per file. zukhruf's CI planner
// weighs a project by it: a test file holds one permit, but the git, npm and
// Nx processes that its tests start take more CPUs than that, and the times
// of its suites leave out the start-up of each file's process (ADR 0030,
// tools/test-split). Each pass starts the file empty, so it holds the last
// pass of the run. Off Linux there is no /proc/self/stat to read it from.
const cpuFile =
  process.platform === 'linux' && Boolean(process.env.ZUKHRUF_TEST_CPU_REPORT)
    ? join(process.cwd(), 'test-cpu.jsonl')
    : undefined;

async function nodeTest(rerun: readonly string[]): Promise<End> {
  if (cpuFile !== undefined) await writeFile(cpuFile, '');
  const node = await new Command(
    process.execPath,
    [`--import=${concurrentTests}`, ...others, ...rerun, ...files],
    {
      env: {
        ...process.env,
        ...(permits === undefined
          ? {}
          : { ZUKHRUF_TEST_PERMITS: permits.path }),
        ...(cpuFile === undefined ? {} : { ZUKHRUF_TEST_CPU: cpuFile }),
      },
      clock: globalThis,
    },
  ).start({ stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });
  const forward = (signal: NodeJS.Signals) => {
    interrupted.abort(signal);
    // On Windows the console gives a Ctrl-C to the test process too, and
    // node.signal() ends that process at once, before it can report.
    if (process.platform !== 'win32') node.signal(signal);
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
    const previous = await lastAttempt(kept);
    if (previous === undefined) {
      return await keep(
        await nodeTest([`--test-rerun-failures=${first}`]),
        first,
        kept,
      );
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

// Node refuses a random order beside a rerun state (ERR_INVALID_ARG_VALUE,
// v26.13.1), so a run in a random order runs every test once, and the state
// waits for the next run.
const randomized = others.some((word) =>
  /^--test-random(?:ize|-seed)(?:=|$)/.test(word),
);
const refused = others.find((word) =>
  /^--test-rerun-failures(?:=|$)/.test(word),
);
if (refused === undefined) {
  const end =
    state === undefined || randomized
      ? await nodeTest([])
      : await failedFirst(state);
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
