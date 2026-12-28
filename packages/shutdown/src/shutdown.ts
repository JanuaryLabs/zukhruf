import { convertProcessSignalToExitCode } from 'node:util';
import { isMainThread } from 'node:worker_threads';

/** The termination signals that start a shutdown: a caller reads which one came from {@link TerminationSignalReceived.terminationSignal}. */
export type TerminationSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

const terminationSignals: readonly TerminationSignal[] = [
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
];

/** `shutdown.signal.reason instanceof TerminationSignalReceived` means that a termination signal is the cause; any other reason of a stop request is the error of a crash. */
export class TerminationSignalReceived extends DOMException {
  readonly terminationSignal: TerminationSignal;

  constructor(terminationSignal: TerminationSignal) {
    super(`The process received ${terminationSignal}`, 'AbortError');
    this.terminationSignal = terminationSignal;
  }
}

// Only as PID 1 does the package end the process itself (ADR 0005). A worker
// thread of PID 1 has the same process.pid, but its exit ends only the worker.
const isPidOne = isMainThread && process.pid === 1;

// Here the process cannot run /bin/sh: the image has none, this user may not
// run it, or the permission model refuses it.
const execveRefused: ReadonlySet<unknown> = new Set([
  'ENOENT',
  'EACCES',
  'ERR_ACCESS_DENIED',
]);

// The exit of Node.js waits for each call in the thread pool, with no limit.
// execve replaces the program in the same process, and the kernel destroys the
// other threads. A shell can refuse a negative status, and the kernel keeps
// only the low 8 bits, so the package keeps them itself.
function endWithoutTheThreadPool() {
  try {
    process.execve?.(
      '/bin/sh',
      ['sh', '-c', `exit ${Number(process.exitCode) & 0xff}`],
      {},
    );
  } catch (error) {
    if (
      !Error.isError(error) ||
      !('code' in error) ||
      !execveRefused.has(error.code)
    ) {
      throw error;
    }
  }
}

// The default of Node.js emits 'exit' before it writes the error, and as PID 1
// the process ends at 'exit', so the error would be lost.
function endAtSecondCrash(error: unknown) {
  console.error(error);
  process.exit(1);
}

export class Shutdown implements Disposable {
  readonly #controller = new AbortController();

  // A second termination signal gets the default action (ADR 0002). The
  // crash listeners stay: see #onCrash.
  readonly #onTerminationSignal = (signal: TerminationSignal) => {
    this.#stopListeningForSignals();
    this.#controller.abort(new TerminationSignalReceived(signal));
  };

  // With a listener, Node.js does not write the error, so the package does
  // (ADR 0003). A crash after a termination signal ends the process at once:
  // process.exit() emits 'exit', and there the process dies by the signal.
  // The default of Node.js would lose the error: with no listener, it emits
  // 'exit' before it writes the error (lib/internal/process/execution.js).
  readonly #onCrash = (error: unknown) => {
    console.error(error);
    if (this.#controller.signal.reason instanceof TerminationSignalReceived) {
      process.exit();
    }
    this.#stopListeningForSignals();
    this.#stopListeningForCrashes();
    if (isPidOne) {
      process.on('uncaughtException', endAtSecondCrash);
      process.on('unhandledRejection', endAtSecondCrash);
    }
    this.#controller.abort(error);
  };

  // After the cleanup, the process dies by the termination signal that caused
  // the shutdown (ADR 0001). The other listeners for that signal go first, or
  // one of them would take it. The kernel does not apply the default action
  // to PID 1, so there the process lives on, and it exits with the code that a
  // shell shows for the signal. After a crash, the exit code is 1 (ADR 0003).
  readonly #onExit = () => {
    const cause: unknown = this.#controller.signal.reason;
    if (cause instanceof TerminationSignalReceived) {
      process.removeAllListeners(cause.terminationSignal);
      process.kill(process.pid, cause.terminationSignal);
      process.exitCode = convertProcessSignalToExitCode(
        cause.terminationSignal,
      );
    } else if (this.#controller.signal.aborted) {
      // The program may have set another failure; 0 is no failure.
      const { exitCode } = process;
      if (exitCode === undefined || exitCode === null || exitCode === 0)
        process.exitCode = 1;
    }
    if (isPidOne && this.#controller.signal.aborted) {
      endWithoutTheThreadPool();
    }
  };

  constructor() {
    for (const signal of terminationSignals) {
      process.on(signal, this.#onTerminationSignal);
    }
    process.on('uncaughtException', this.#onCrash);
    process.on('unhandledRejection', this.#onCrash);
    process.on('exit', this.#onExit);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  #stopListeningForSignals() {
    for (const signal of terminationSignals) {
      process.off(signal, this.#onTerminationSignal);
    }
  }

  #stopListeningForCrashes() {
    process.off('uncaughtException', this.#onCrash);
    process.off('unhandledRejection', this.#onCrash);
  }

  // A stop request that came before the end of the scope stays. Each listener
  // left after it ends the process by its cause, so the end of the scope
  // removes none of them.
  [Symbol.dispose](): void {
    if (this.#controller.signal.aborted) {
      return;
    }
    this.#stopListeningForSignals();
    this.#stopListeningForCrashes();
    process.off('exit', this.#onExit);
    this.#controller.abort(
      new DOMException('The shutdown scope ended', 'AbortError'),
    );
  }
}
