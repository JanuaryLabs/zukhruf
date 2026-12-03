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
// not all at once: on 2026-12-01 every file at once crashed a 14-core Mac (a
// watchdog reset) and starved CI's 4-CPU runners, because each run limits
// only itself while Nx runs several runs. This default stays until a limit
// shared by every run of the machine replaces it (#6828).
//
// With `--failed-first=<file>`, a run after a red run first runs only the
// tests that did not pass in it, through Node's `--test-rerun-failures` on a
// copy of that file. When they pass, a second run runs every other test. Its
// state holds only the tests, not the suites, that passed in the first run:
// Node skips every test of a suite that passed, and the preload puts each
// test in a suite (ADR 0026). So each test runs once, and a green run ran
// every test. A green run deletes the file, so the run after it is one run of
// every test (ADR 0027).
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Command, type End } from '@zukhruf/process';

import { testFile } from './test-file.ts';

// A URL, since Node reads a Windows path in `--import` as a URL scheme.
const concurrentTests = pathToFileURL(
  join(import.meta.dirname, `concurrent-tests${extname(import.meta.filename)}`),
).href;

const selectionMarker = '--selection=';
const stateMarker = '--failed-first=';
const words = process.argv.slice(2);
const forwarded = words.filter(
  (word) => !word.startsWith(selectionMarker) && !word.startsWith(stateMarker),
);
const selection = words
  .filter((word) => word.startsWith(selectionMarker))
  .map((word) => word.slice(selectionMarker.length));
const state = words
  .findLast((word) => word.startsWith(stateMarker))
  ?.slice(stateMarker.length);
const namesTestFile = (word: string) =>
  !word.startsWith('-') && testFile.test(word);
const named = forwarded.filter(namesTestFile);
const others = forwarded.filter((word) => !namesTestFile(word));
const files = named.length > 0 ? named : selection;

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

// node --test reads no stdin. The test process starts in its own session
// (process ADR 0004), so the Ctrl-C of a terminal reaches only this process,
// which passes it on, as it passes on SIGTERM and SIGHUP (process ADR 0011).
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

async function nodeTest(rerun: readonly string[]): Promise<End> {
  const node = await new Command(
    process.execPath,
    [`--import=${concurrentTests}`, ...others, ...rerun, ...files],
    { env: process.env, clock: globalThis },
  ).start({ stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });
  const forward = (signal: NodeJS.Signals) => node.signal(signal);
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
    const failed = await nodeTest([`--test-rerun-failures=${first}`]);
    if (failed.exitCode !== 0) return await keep(failed, first, kept);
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
      'The tests that did not pass in the last run pass now. The other tests run next.\n',
    );
    return await keep(
      await nodeTest([`--test-rerun-failures=${rest}`]),
      rest,
      kept,
    );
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
