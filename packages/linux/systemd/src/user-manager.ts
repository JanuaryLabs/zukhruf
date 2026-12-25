import { LocalManager } from './local-manager.ts';
import type { AbsolutePath } from './names.ts';
import {
  type CancelOptions,
  type SystemdOptions,
  UNATTENDED,
  runSystemdProgram,
} from './program.ts';
import { type Columns, tableRows } from './table.ts';
import type { RuntimeOptions } from './unit-files.ts';

/** The manager of the user of this process: `systemctl --user`. */
export class UserManager extends LocalManager<
  'any',
  readonly [runtimeScope: '--user']
> {
  readonly #options: SystemdOptions;

  constructor(options: SystemdOptions) {
    super(['--user'], options);
    this.#options = options;
  }

  /** Asks the manager: the first entry of its UnitPath that ends in /systemd/user, below the home folder, or below /run with `runtime`. */
  async folder(options?: RuntimeOptions): Promise<AbsolutePath> {
    const folder = (await this.unitPath(options)).find(
      (path) =>
        path.endsWith('/systemd/user') &&
        (options?.runtime !== true || path.startsWith('/run/')),
    );
    if (folder === undefined)
      throw new Error('systemctl gave no folder of a user in UnitPath');
    return folder;
  }

  /** Whether logind keeps this manager running with nobody logged in, and starts it at boot. */
  async lingering(options?: CancelOptions): Promise<boolean> {
    const stdout = await runSystemdProgram(
      'loginctl',
      [...UNATTENDED, 'list-users', '--json=short'],
      this.#options,
      options,
    );
    const uid = process.getuid?.();
    // logind lists no user who neither lingers nor is logged in.
    return tableRows('loginctl', stdout, USER_COLUMNS).some(
      (row) => row.uid === uid && row.linger,
    );
  }
}

/** An object of `list-users --json=short`. */
interface UserRow {
  uid: number;
  linger: boolean;
}

const USER_COLUMNS: Columns<UserRow> = {
  uid: (value) => typeof value === 'number',
  linger: (value) => typeof value === 'boolean',
};
