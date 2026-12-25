import { assignments } from './assignment.ts';
import { type SystemConnection, askManager } from './manager.ts';
import { MountFile } from './mount-file.ts';
import { type AbsolutePath, checkArgument } from './names.ts';
import {
  type CancelOptions,
  type SystemdOptions,
  UNATTENDED,
} from './program.ts';
import { jobFlags } from './unit.ts';
import type { TimeSpan } from './values.ts';

/** The managers that systemd-mount(1) reaches. It has no `--capsule`, and refuses `--user` with `--machine`. */
export type MountConnection =
  readonly [runtimeScope: '--user'] | SystemConnection;

/** systemd-mount has no `--job-mode`: its jobs always have the mode `fail`. */
type MountOptions = CancelOptions & {
  /** Resolves when the job is in the queue. */
  noBlock?: true;
};

/** Mounts with no file. Their names come from the folder, as `pathUnitName` makes them, because systemd-mount has no option for one. For a manager with no transport, systemd-mount first follows the symlinks in the path of the folder. A folder that already has a unit rejects, also when that unit is a mount that failed: `resetFailed()` of its `Mount` ends it. */
export class SystemdMount {
  readonly connection: MountConnection;
  readonly #options: SystemdOptions;

  constructor(connection: MountConnection, options: SystemdOptions) {
    this.connection = connection;
    this.#options = options;
  }

  /** `automount`: the mount happens at the first use of the folder. */
  async mount(
    definition: {
      What: string;
      Where: AbsolutePath;
      Type?: string;
      Options?: string;
      automount?: { readonly idle: TimeSpan };
    },
    options?: MountOptions,
  ): Promise<void> {
    const { Where, automount, ...mount } = definition;
    checkArgument(Where, 'Where');
    // systemd keeps the mount in a unit file of its own, with no `Where`, and reads it again at a reload: a newline in a value would then begin another key.
    new MountFile({ manager: 'any', Mount: { ...mount, Where: '/transient' } });
    await this.#run(
      [
        ...(mount.Type === undefined ? [] : [`--type=${mount.Type}`]),
        ...(mount.Options === undefined ? [] : [`--options=${mount.Options}`]),
        ...(automount === undefined
          ? []
          : ['--automount=yes', ...idleTimeout(automount.idle)]),
      ],
      [mount.What, Where],
      options,
    );
  }

  /** Stops the mount and the automount of the folder, also those that have a file. */
  async unmount(where: AbsolutePath, options?: MountOptions): Promise<void> {
    checkArgument(where, 'where');
    await this.#run(['--umount'], [where], options);
  }

  async #run(
    flags: readonly string[],
    operands: readonly string[],
    options?: MountOptions,
  ): Promise<void> {
    await askManager(
      'systemd-mount',
      this.connection,
      [...UNATTENDED, ...jobFlags(options), ...flags, '--', ...operands],
      this.#options,
      options,
    );
  }
}

function idleTimeout(idle: TimeSpan): readonly string[] {
  return assignments('Automount', { TimeoutIdleSec: idle }).map((assignment) =>
    assignment.replace('TimeoutIdleSec=', '--timeout-idle-sec='),
  );
}
