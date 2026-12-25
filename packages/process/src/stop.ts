import type { ChildProcess } from 'node:child_process';

import { type Clock, Latch, poll } from '@zukhruf/async';

import type { End } from './end.ts';
import { errorCode } from './error-code.ts';

/** The program and what it started, as this system can reach them. */
export interface Members {
  /** The pid of the program. */
  readonly pid: number;
  /**
   * Ends them. Resolves when they are gone, on Windows when the program alone
   * has exited, or when nothing more can be sent.
   */
  stop(): Promise<void>;
  /** Sends `name` to all of them; false when none is left. */
  signal(name: NodeJS.Signals): boolean;
}

/** What a stop reads of a started program. */
interface Stoppable {
  readonly pid: number;
  /** Opens when the program has exited. */
  readonly exit: Latch<End>;
  /** Milliseconds on `clock` until a stop kills. */
  readonly grace: number;
  readonly clock: Clock;
}

/** The process group of a program under the keeper (ADR 0005). */
export class ProcessGroup implements Members {
  readonly pid: number;
  readonly #program: Stoppable;

  constructor(program: Stoppable) {
    this.pid = program.pid;
    this.#program = program;
  }

  /**
   * SIGTERM and then SIGCONT to the group, and SIGKILL to the group when it
   * still runs after the grace. Resolves when the program has ended and no
   * member of the group is left.
   *
   * After the program ends, a member that SIGTERM ended, or the watcher of the
   * keeper, can still be in the group for a moment, until it exits and its new
   * parent reaps it, so the group is polled until it is empty. After the SIGKILL
   * nothing in the group can run, so nothing is polled then.
   *
   * The grace is on `clock`. The poll is in real time: the system empties the
   * group, whatever clock a test gives.
   */
  async stop(): Promise<void> {
    const { exit, grace, clock } = this.#program;
    this.signal('SIGTERM');
    // A frozen member gets the SIGTERM only when it runs again, so it would wait
    // out the grace; systemd's kill_and_sigcont sends SIGCONT for the same reason.
    this.signal('SIGCONT');
    const killed = new Latch();
    const timer = clock.setTimeout(() => {
      this.signal('SIGKILL');
      killed.open();
    }, grace);
    const settled = new AbortController();
    try {
      const killedFirst = await Promise.race([
        exit.wait().then(() => false),
        killed.wait().then(() => true),
      ]);
      if (killedFirst) return;
      const emptied = poll(async () => (this.#isEmpty() ? true : undefined), {
        interval: 10,
        clock: globalThis,
        signal: settled.signal,
      }).catch((error: unknown) => {
        if (!settled.signal.aborted) throw error;
      });
      await Promise.race([killed.wait(), emptied]);
    } finally {
      settled.abort();
      clock.clearTimeout(timer);
    }
  }

  /**
   * macOS answers EPERM, not ESRCH, for a group whose members are all zombies
   * that wait for their parent to reap them: the program between the end of its
   * stdout and its reaping (probed 2026-11-27). Nothing in such a group runs, so
   * neither answer leaves anything to signal, and the signal gives false.
   */
  signal(name: NodeJS.Signals): boolean {
    try {
      process.kill(-this.pid, name);
      return true;
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'ESRCH' && code !== 'EPERM') throw error;
      return false;
    }
  }

  #isEmpty(): boolean {
    try {
      process.kill(-this.pid, 0);
      return false;
    } catch (error) {
      const code = errorCode(error);
      // EPERM: only zombies are left, not reaped yet (see signal).
      if (code === 'EPERM') return false;
      if (code === 'ESRCH') return true;
      throw error;
    }
  }
}

/** The part of execa's subprocess, spawned with `killDescendants`, that ends a tree. */
interface TreeKiller {
  /** Runs `taskkill /T /F`; false when the program has exited. */
  kill(name: NodeJS.Signals): boolean;
  readonly nodeChildProcess: ChildProcess;
}

/**
 * The process tree of a program on Windows, which has no process groups and no
 * signal that a program can handle. The tree is found through the program, so
 * once the program has exited, nothing reaches what it started. Not proven on
 * Windows: backlog #6161.
 */
export class ProcessTree implements Members {
  readonly pid: number;
  readonly #program: Stoppable;
  readonly #killer: TreeKiller;

  constructor(program: Stoppable, killer: TreeKiller) {
    this.pid = program.pid;
    this.#program = program;
    this.#killer = killer;
  }

  /**
   * Kills the tree at once. A taskkill that hangs or fails leaves the program
   * running, so the program alone is killed when the grace has passed.
   * Resolves at the exit of the program, or at that kill. The taskkill ends what
   * the program started, and nothing waits for that end.
   */
  async stop(): Promise<void> {
    const { exit, grace, clock } = this.#program;
    this.#killer.kill('SIGTERM');
    const killed = new Latch();
    const timer = clock.setTimeout(() => {
      this.#killer.nodeChildProcess.kill('SIGKILL');
      killed.open();
    }, grace);
    try {
      await Promise.race([exit.wait(), killed.wait()]);
    } finally {
      clock.clearTimeout(timer);
    }
  }

  signal(name: NodeJS.Signals): boolean {
    // taskkill gets no signal name, so it would end the tree at a SIGWINCH, which
    // the kill of Node.js refuses on Windows.
    return name === 'SIGWINCH'
      ? this.#killer.nodeChildProcess.kill(name)
      : this.#killer.kill(name);
  }
}
