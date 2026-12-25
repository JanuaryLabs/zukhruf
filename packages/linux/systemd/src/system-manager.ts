import { LocalManager } from './local-manager.ts';
import type { AbsolutePath } from './names.ts';
import type { SystemdOptions } from './program.ts';
import type { RuntimeOptions } from './unit-files.ts';
import type { ManagerKind } from './values.ts';

/** The manager of the machine: `systemctl --system`. A change needs root. */
export class SystemManager extends LocalManager<
  ManagerKind,
  readonly [runtimeScope: '--system']
> {
  constructor(options: SystemdOptions) {
    super(['--system'], options);
  }

  /** /etc/systemd/system, or /run/systemd/system with `runtime`. */
  async folder(options?: RuntimeOptions): Promise<AbsolutePath> {
    options?.signal?.throwIfAborted();
    return options?.runtime === true
      ? '/run/systemd/system'
      : '/etc/systemd/system';
  }
}
