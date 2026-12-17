import type { Clock } from '@zukhruf/async';
import { Command, type Environment, ExitError } from '@zukhruf/process';

export type Platform = 'darwin' | 'linux';

/** A process that listens on a TCP port of this machine. */
export interface Listener {
  readonly program: string;
  /** The local address as the listing prints it, with no zone: `127.0.0.1`, `*`, `0.0.0.0`, `[::1]`, `[::]`; lsof's IPv6 `*` is `[::]`. */
  readonly address: string;
  readonly port: number;
  readonly pid: number;
}

/** The listening TCP sockets of this machine, by `lsof` on macOS and `ss` on Linux (ADR 0008). */
export class ProcessListeners {
  readonly #platform: Platform;
  readonly #clock: Clock;
  readonly #env: Environment;

  constructor(input: {
    readonly platform: Platform;
    readonly clock: Clock;
    readonly env: Environment;
  }) {
    this.#platform = input.platform;
    this.#clock = input.clock;
    this.#env = input.env;
  }

  /**
   * Listeners whose program, in lower case, is in `programs`; a child of
   * another of them is left out, as the child server that a llama.cpp router
   * runs for each loaded model. Rejects with the signal's reason when it
   * aborts.
   */
  async list(
    programs: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<Listener[]> {
    const found = (await this.#sockets(signal)).filter(({ program }) =>
      programs.has(program.toLowerCase()),
    );
    const pids = new Set(found.map(({ pid }) => pid));
    // A listener is a child of another one only when there are two of them.
    const parentOf =
      pids.size < 2
        ? new Map<number, number>()
        : await this.#parents(pids, signal);
    return found.filter(({ pid }) => {
      const parent = parentOf.get(pid);
      return parent === undefined || !pids.has(parent);
    });
  }

  async #sockets(signal: AbortSignal): Promise<Listener[]> {
    if (this.#platform === 'darwin') {
      const run = await this.#run(
        'lsof',
        ['-nP', '-iTCP', '-sTCP:LISTEN', '+c', '0', '-Fpcnt'],
        signal,
      );
      // lsof exits with 1 when no socket matches.
      if (run.exitCode === 1) return [];
      if (run.exitCode !== 0) throw new ExitError('lsof', run);
      return lsofListeners(run.stdout);
    }
    const run = await this.#run('ss', ['-ltnpH'], signal);
    if (run.exitCode !== 0) throw new ExitError('ss', run);
    return ssListeners(run.stdout);
  }

  /** The parent of each pid that still runs, from `ps -o pid=,ppid=`, which macOS and procps both take. */
  async #parents(
    pids: ReadonlySet<number>,
    signal: AbortSignal,
  ): Promise<Map<number, number>> {
    const run = await this.#run(
      'ps',
      ['-o', 'pid=,ppid=', '-p', [...pids].join(',')],
      signal,
    );
    // ps exits with 1 when a pid matches no process: that listener ended since the listing.
    if (run.exitCode !== 0 && run.exitCode !== 1)
      throw new ExitError('ps', run);
    const parentOf = new Map<number, number>();
    for (const line of run.stdout.split('\n')) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (pid !== undefined && ppid !== undefined) parentOf.set(pid, ppid);
    }
    return parentOf;
  }

  #run(file: string, args: readonly string[], signal: AbortSignal) {
    return new Command(file, args, {
      env: this.#env,
      clock: this.#clock,
    }).run({ signal });
  }
}

/**
 * A local address and its port: `127.0.0.1:9931`, `*:9931`, `[::1]:9931`, and
 * `127.0.0.53%lo:53`, whose zone, the interface that ss prints after `%`, is
 * left out.
 */
function localAddress(text: string): Pick<Listener, 'address' | 'port'> {
  const colon = text.lastIndexOf(':');
  return {
    address: text.slice(0, colon).replace(/%.*$/, ''),
    port: Number(text.slice(colon + 1)),
  };
}

/**
 * `lsof -F pcnt`: a `p<pid>` line, then `c<command>`, then for each socket
 * `f<fd>`, `t<type>` and `n<address>`. lsof prints the wildcard of both
 * families as `*`; the type `IPv6` makes it `[::]`, as `ss` prints it.
 */
function lsofListeners(output: string): Listener[] {
  const listeners: Listener[] = [];
  let program = '';
  let pid = 0;
  let type = '';
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    if (line.startsWith('c')) program = line.slice(1);
    if (line.startsWith('t')) type = line.slice(1);
    if (line.startsWith('n')) {
      const local = localAddress(line.slice(1));
      listeners.push({
        program,
        address:
          local.address === '*' && type === 'IPv6' ? '[::]' : local.address,
        port: local.port,
        pid,
      });
    }
  }
  return listeners;
}

/**
 * `ss -ltnpH`: `LISTEN 0 4096 127.0.0.1:9931 0.0.0.0:* users:(("llama-server",pid=1,fd=3))`.
 * Each process that holds the socket is a listener; a socket of another
 * user's process has no `users:` and is no listener of this list.
 */
function ssListeners(output: string): Listener[] {
  return output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      const local = localAddress(line.trim().split(/\s+/)[3] ?? '');
      return [...line.matchAll(/\("(?<program>[^"]+)",pid=(?<pid>\d+)/g)].map(
        (user) => ({
          program: user.groups?.['program'] ?? '',
          ...local,
          pid: Number(user.groups?.['pid']),
        }),
      );
    });
}
