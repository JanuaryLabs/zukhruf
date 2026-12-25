import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

import { poll } from '@zukhruf/async';

import { findFile } from '../file.ts';

/**
 * The path of the program `name` on the PATH of this process, for a command
 * whose environment has no PATH: the folder of a program differs between
 * systems (NixOS has no `/bin/sleep` and no `/usr/bin/true`).
 */
export async function programPath(name: string): Promise<string> {
  const found = await findFile(name, process.env, process.cwd());
  if (found.kind === 'refused') throw found.cause;
  if (found.kind !== 'found') throw new Error(found.why);
  return found.path;
}

/** The state that `ps` shows for `pid`, and '' when no process has the pid. */
function readState(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8',
    }).trim();
  } catch (error) {
    // ps exits with 1 when no process has the pid.
    if (Reflect.get(Object(error), 'status') === 1) return '';
    throw error;
  }
}

/**
 * Whether `pid` runs: it exists and has not ended. ps shows Z for a zombie that
 * waits for its parent, and on Linux X for one that its parent is reaping.
 */
export function running(pid: number): boolean {
  return /^[^ZX]/.test(readState(pid));
}

/**
 * Blocks this program, its event loop too, until `met` is true for the state of
 * `pid`. Only what other processes do without this program can make it true:
 * one that writes to a full pipe of this program waits for its event loop.
 *
 * The timeout of a test cannot fire in a blocked program, so this throws when
 * the process is gone, or after 60 s. To write a line or to exit, a process
 * needs only CPU time: at most 1 s with 40 copies of a test file on 32 CPUs.
 * The test runner gives a test 300 s.
 */
export function blockUntil(
  pid: number,
  awaited: string,
  met: (state: string) => boolean,
): void {
  const start = performance.now();
  for (;;) {
    const state = readState(pid);
    if (met(state)) return;
    const waited = Math.round(performance.now() - start);
    if (state === '' || waited > 60_000)
      throw new assert.AssertionError({
        message: `${awaited}: not so after ${waited} ms, and ps shows '${state}' for the process ${pid}`,
      });
  }
}

/**
 * Blocks this program until Node.js can find the exit of `pid`, a child that
 * it has not reaped. On Linux, ps shows a zombie before the last thread of the
 * program has ended, with an 'l' for the threads, and the exit comes only then.
 */
export function blockUntilExitWaits(pid: number): void {
  blockUntil(pid, 'its exit waits to be found', (state) =>
    /^Z[^l]*$/.test(state),
  );
}

/**
 * Whether the process group `pgid` has a member, a zombie too: macOS answers
 * EPERM for a group of zombies that are not reaped yet.
 */
export function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), 'code');
    if (code === 'EPERM') return true;
    if (code === 'ESRCH') return false;
    throw error;
  }
}

/** SIGKILL to the group; ESRCH and EPERM say that no member of it runs. */
export function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), 'code');
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
  }
}

/**
 * The processes with these pids, which a test expects to end by themselves.
 * Disposal sends SIGKILL to those that still run, so a test that fails leaves
 * none.
 */
export class Processes implements Disposable {
  readonly #pids: readonly number[];

  constructor(pids: readonly number[]) {
    this.#pids = pids;
  }

  /** Resolves with true once none of them runs. */
  gone(signal: AbortSignal): Promise<true> {
    return poll(async () => (this.#running().length === 0 ? true : undefined), {
      interval: 20,
      clock: globalThis,
      signal,
    });
  }

  [Symbol.dispose](): void {
    for (const pid of this.#running()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        // The process can end between the look of ps and the signal.
        if (Reflect.get(Object(error), 'code') !== 'ESRCH') throw error;
      }
    }
  }

  #running(): number[] {
    return this.#pids.filter(running);
  }
}

export function groupOf(pid: number): number {
  return Number(
    execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
      encoding: 'utf8',
    }).trim(),
  );
}

/** The text that a process wrote so far: '' while it has not made the file. */
export function writtenSoFar(file: string): Promise<string> {
  return readFile(file, 'utf8').catch((error: unknown) => {
    if (Reflect.get(Object(error), 'code') === 'ENOENT') return '';
    throw error;
  });
}

/** The pids that a process wrote so far, one on each line. */
export async function pidsOf(file: string): Promise<number[]> {
  return (await writtenSoFar(file)).split('\n').filter(Boolean).map(Number);
}

/** The pid that a process wrote, once it is there. */
export function pidIn(file: string, signal: AbortSignal): Promise<number> {
  return poll(async () => (await pidsOf(file))[0], {
    interval: 20,
    clock: globalThis,
    signal,
  });
}

/** The pid of a process and of its child, once both are there. */
export function pidsIn(
  file: string,
  signal: AbortSignal,
): Promise<readonly [number, number]> {
  return poll(
    async () => {
      const [process, child] = await pidsOf(file);
      return process === undefined || child === undefined
        ? undefined
        : ([process, child] as const);
    },
    { interval: 20, clock: globalThis, signal },
  );
}
