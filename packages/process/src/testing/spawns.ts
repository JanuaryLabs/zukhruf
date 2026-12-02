import { AsyncLocalStorage } from 'node:async_hooks';
import { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';

import { killGroup } from './processes.ts';

const act = new AsyncLocalStorage<Spawns>();

/**
 * The child processes that one act spawns, heard on Node's `child_process`
 * diagnostics channel. The channel is the whole process's, and the tests of a
 * file run at the same time (@zukhruf/nx ADR 0026), so it also speaks for the
 * spawns of other tests. A spawn is this act's when it comes in the async
 * context of {@link Spawns.run}: Node publishes on the channel synchronously,
 * in the context of the call that spawns. The store is this object, so the
 * spawns of two tests never mix. Disposal stops listening and kills the
 * process group of each spawn.
 */
export class Spawns implements Disposable {
  readonly processes: ChildProcess[] = [];
  readonly #listener: (message: unknown) => void;

  /** `onSpawn` runs in the spawn, before the spawning call returns. */
  constructor(onSpawn?: (child: ChildProcess) => void) {
    this.#listener = (message) => {
      if (
        act.getStore() === this &&
        typeof message === 'object' &&
        message !== null &&
        'process' in message &&
        message.process instanceof ChildProcess
      ) {
        this.processes.push(message.process);
        onSpawn?.(message.process);
      }
    };
    subscribe('child_process', this.#listener);
  }

  /** Runs `spawner`, and counts the spawns in its async context as this act's. */
  run<T>(spawner: () => T): T {
    return act.run(this, spawner);
  }

  /**
   * The pids of the spawns. The channel speaks before the pid exists, so they
   * are read at the end.
   */
  get pids(): number[] {
    return this.processes
      .map((child) => child.pid)
      .filter((pid): pid is number => pid !== undefined);
  }

  [Symbol.dispose](): void {
    unsubscribe('child_process', this.#listener);
    for (const pgid of this.pids) killGroup(pgid);
  }
}
