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

/** Whether `pid` runs: it exists and is not a zombie that waits for its parent. */
export function running(pid: number): boolean {
  try {
    const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8',
    }).trim();
    return stat !== '' && !stat.startsWith('Z');
  } catch (error) {
    // ps exits with 1 when no process has the pid.
    if (Reflect.get(Object(error), 'status') === 1) return false;
    throw error;
  }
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
    for (const pid of this.#running()) process.kill(pid, 'SIGKILL');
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
