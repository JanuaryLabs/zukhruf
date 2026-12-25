import { poll } from '@zukhruf/async';

import { ProcessesNotMovedError } from './errors.ts';
import { type Connection, Manager, askManager } from './manager.ts';
import type { CancelOptions, SystemdOptions } from './program.ts';
import { render } from './render.ts';
import { Scope } from './scope.ts';
import { Slice, type SliceName } from './slice.ts';
import type { ScopeName } from './systemd-run.ts';

/** A scope for processes that run already, which systemd before 263 makes only over the bus of a manager. By its source, 263 also takes `PIDs` for a scope in the socket method `io.systemd.Unit.StartTransient`; that is read and not run (zukhruf #11004). */
export class Busctl {
  readonly connection: Connection;
  readonly #options: SystemdOptions;

  constructor(connection: Connection, options: SystemdOptions) {
    this.connection = connection;
    this.#options = options;
  }

  /**
   * `StartTransientUnit` of org.freedesktop.systemd1(5). Limits go through `Scope.setProperties()`.
   *
   * Resolves when the job of the scope is over. The answer of the manager comes before it moves the processes, so each call also runs `systemctl show`, again until the job is over. There is no deadline: a slice that starts slowly makes the call wait. `signal` ends the wait, and so does a `systemctl show` that fails: the call then rejects with its error, such as a ManagerUnavailableError when the manager is gone. While the manager runs, the job goes on, and can still move the processes.
   *
   * Rejects with a ProcessesNotMovedError when the manager did not move each process, such as one of another user in a user manager. Those that it moved stay in the scope, which is `failed` and keeps its name until `resetFailed()`. When one of the processes is gone at the call, the call rejects and moves none.
   *
   * A scope that is gone after its job counts as moved, because it ends with its last process. The manager also forgets a scope that it never started, and nothing tells the two apart: when the slice fails, when a drop-in for scopes has a condition that does not hold or `CollectMode=inactive-or-failed`, or when somebody cancels the job. systemd 259 starts a scope for a process that ended after the call, and that scope is empty and does not end.
   */
  async scope(
    definition: {
      name: ScopeName;
      pids: readonly [number, ...number[]];
      Description?: string;
      Slice?: SliceName;
    },
    options?: CancelOptions,
  ): Promise<void> {
    const { name, pids, Description, Slice: slice } = definition;
    const manager = new Manager(this.connection, this.#options);
    if (pids.includes(0))
      throw new RangeError(
        'pids has a 0, which systemd reads as the busctl of this call',
      );
    // systemd keeps the scope in a unit file of its own and reads it again at a reload. 259 takes a newline here, and the text after it is then another key.
    if (Description !== undefined) render({ Unit: { Description } });
    const properties = [
      ['PIDs', 'au', String(pids.length), ...pids.map(String)],
      ...(Description === undefined ? [] : [['Description', 's', Description]]),
      ...(slice === undefined
        ? []
        : [['Slice', 's', new Slice(manager, slice).name]]),
    ];
    const scope = new Scope(manager, name);
    const args = [
      '--allow-interactive-authorization=no',
      '--no-pager',
      'call',
      '--',
      'org.freedesktop.systemd1',
      '/org/freedesktop/systemd1',
      'org.freedesktop.systemd1.Manager',
      'StartTransientUnit',
      'ssa(sv)a(sa(sv))',
      scope.name,
      'fail',
      String(properties.length),
      ...properties.flat(),
      NO_OTHER_UNITS,
    ];
    await askManager('busctl', this.connection, args, this.#options, options);
    const { Result } = await poll(
      async () => {
        const facts = await scope.show(['Job', 'Result'], options);
        return facts.Job === '' ? facts : undefined;
      },
      {
        interval: JOB_POLL_MS,
        signal: options?.signal,
        clock: this.#options.clock,
      },
    );
    // The other results come after the processes were moved, such as `oom-kill`.
    if (Result === 'resources') throw new ProcessesNotMovedError(name);
  }
}

const JOB_POLL_MS = 50;

/** The length of the last list of the call. */
const NO_OTHER_UNITS = '0';
