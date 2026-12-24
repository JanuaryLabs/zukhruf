import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { isErrno } from '@zukhruf/fs';

import type { PackagedSnapshot } from './snapshot/snapshot.ts';
import { acquire } from './snapshot/snapshots.ts';

// The lines of error output that a fail shows for each failed task.
const shownLines = 20;

// One task in nx's summary of its last run, `run.json` in the cache folder.
export interface Task {
  readonly projectName: string;
  readonly target: string;
  readonly hash: string;
  readonly cacheStatus: string;
  readonly status: number;
}

// What one run of nx tasks gave. A fail holds what the step shows: a
// headline, then the indented lines that explain it.
export type TaskRun =
  | { readonly kind: 'ran'; readonly tasks: readonly Task[] }
  | {
      readonly kind: 'failed';
      readonly headline: string;
      readonly details: readonly string[];
    };

// Runs nx with `args` in the snapshot and reads the summary of its run, which
// nx writes to `run.json` in the nx cache of the hook. Each run writes the
// same file, so one run at a time uses that cache: a run waits while another
// hook runs one there. `waiting` is called once when the run waits.
export async function runTasks(
  snapshot: PackagedSnapshot,
  args: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string>>;
    readonly waiting: () => void;
  },
): Promise<TaskRun> {
  const cache = snapshot.nxCacheDirectory;
  using _ = await acquire(`${cache}.lock`, options.waiting, globalThis);
  // A run that ends before its tasks writes no summary, so the summary of an
  // older run must not stay.
  await rm(join(cache, 'run.json'), { force: true });
  const { status, stdout, stderr } = await snapshot.bin('nx', args, {
    env: options.env ?? {},
  });
  const tasks = await lastRun(cache);
  if (status === 0) return { kind: 'ran', tasks };
  // nx exits with 130 when a task fails, so each code other than 0 is a fail.
  const failed = tasks.filter((task) => task.status !== 0);
  if (failed.length === 0)
    return {
      kind: 'failed',
      headline: `nx exited with ${String(status)}`,
      details: shown(`${stdout}\n${stderr}`),
    };
  const details: string[] = [];
  for (const task of failed) {
    if (failed.length > 1) details.push(`  ${taskName(task)}`);
    const file = join(cache, 'terminalOutputs', task.hash);
    const output = await readFile(file, 'utf8').catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return '';
      throw error;
    });
    details.push(...failure(output, file));
  }
  return {
    kind: 'failed',
    headline: `${failed.length} of ${tasks.length} tasks failed: ${failed.map(taskName).join(', ')}`,
    details,
  };
}

// Up to 20 lines of output, indented, and the number of the other lines.
function shown(output: string): string[] {
  const lines = outputLines(output);
  const more = lines.length - shownLines;
  return [
    ...lines.slice(0, shownLines).map((line) => `  ${line}`),
    ...(more > 0 ? [`  … ${more} more lines`] : []),
  ];
}

// Up to 20 lines of a failed task's output that explain the fail, indented,
// then the number of the other lines and the file that holds them all. The
// first line of a task's output is the command that nx echoes, and it is left
// out. node:test prints its failing tests last, after the line `✖ failing
// tests:`, so the lines from the last such line are shown; any other output
// shows its last lines, where a tool prints its error and exits.
function failure(output: string, file: string): string[] {
  const lines = outputLines(output).filter(
    (line, index) => !(index === 0 && line.startsWith('> ')),
  );
  const failing = lines.findLastIndex(
    (line) => line.trim() === '✖ failing tests:',
  );
  const kept =
    failing === -1
      ? lines.slice(-shownLines)
      : lines.slice(failing, failing + shownLines);
  const more = lines.length - kept.length;
  return [
    ...kept.map((line) => `  ${line}`),
    ...(more > 0 ? [`  … ${more} more lines in ${file}`] : []),
  ];
}

// The lines of output that are not blank, without terminal control codes.
function outputLines(output: string): string[] {
  return stripVTControlCharacters(output)
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
}

async function lastRun(cache: string): Promise<Task[]> {
  let summary: unknown;
  try {
    summary = JSON.parse(await readFile(join(cache, 'run.json'), 'utf8'));
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return [];
    throw error;
  }
  const tasks =
    typeof summary === 'object' && summary !== null && 'tasks' in summary
      ? summary.tasks
      : undefined;
  if (!Array.isArray(tasks))
    throw new TypeError(
      `nx wrote a run.json without tasks: ${JSON.stringify(summary)}`,
    );
  return tasks.map((task: unknown) => {
    if (!isTask(task))
      throw new TypeError(
        `nx wrote a task that is not known: ${JSON.stringify(task)}`,
      );
    return task;
  });
}

function isTask(value: unknown): value is Task {
  return (
    typeof value === 'object' &&
    value !== null &&
    'projectName' in value &&
    typeof value.projectName === 'string' &&
    'target' in value &&
    typeof value.target === 'string' &&
    'hash' in value &&
    typeof value.hash === 'string' &&
    'cacheStatus' in value &&
    typeof value.cacheStatus === 'string' &&
    'status' in value &&
    typeof value.status === 'number'
  );
}

// The task as a person runs it: nx's task id also holds the configuration.
function taskName(task: Task): string {
  return `${task.projectName}:${task.target}`;
}
