import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { extname } from 'node:path';

import type { Docker } from '@zukhruf/docker';

import { START_LABEL } from './labels.ts';

const PROGRAM = `guard${extname(import.meta.filename)}`;

/**
 * Removes the containers of a start that were created and never started, when
 * the start or this process ends before `release()`.
 */
export interface StartGuard extends Disposable {
  /** On each container of the start. */
  readonly labels: Readonly<Record<string, string>>;
  /** The reaper works, so it removes what this process leaves from now on. */
  release(): void;
}

/**
 * Starts a guard in a process of its own, which outlives this one: nothing on
 * the engine ends a container that never started, and until the reaper runs
 * nothing removes it (ADR 0005). It has a process group of its own, so that a
 * Ctrl-C does not end it too.
 */
export async function startGuard(docker: Docker): Promise<StartGuard> {
  const start = randomUUID();
  const guard = spawn(
    process.execPath,
    [PROGRAM, docker.host, `${START_LABEL}=${start}`],
    {
      cwd: import.meta.dirname,
      detached: true,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    },
  );
  await once(guard, 'spawn');
  guard.unref();
  // A guard that ended has nobody to tell.
  guard.stdin.on('error', () => {});
  return {
    labels: { [START_LABEL]: start },
    release: () => void guard.stdin.end('.'),
    [Symbol.dispose]: () => void guard.stdin.end(),
  };
}
