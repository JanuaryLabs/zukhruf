import type { Systemctl } from './manager.ts';
import type { AbsolutePath } from './names.ts';
import {
  type CancelOptions,
  type SystemdOptions,
  UNATTENDED,
  completeSystemdProgram,
} from './program.ts';

/** Unit files in a disk image, with one file system or with a GPT partition table: `systemctl --image`. Its files are not on this machine, so it has no folder. It needs root, for a loop device, and an `os-release` in the image. Only the unit file commands work: systemctl refuses `cat`, `show` and `start`. In an image that is read-only, `enable` says that the unit "does not exist". */
export class DiskImage implements Systemctl {
  readonly #selection: readonly string[];
  readonly #options: SystemdOptions;

  constructor(
    image: AbsolutePath,
    options: SystemdOptions & {
      /** systemd.image-policy(7). Absent: systemctl's own policy, `*`. */
      policy?: string;
    },
  ) {
    this.#selection = [
      `--image=${image}`,
      ...(options.policy === undefined
        ? []
        : [`--image-policy=${options.policy}`]),
    ];
    this.#options = options;
  }

  async systemctl(
    args: readonly [verb: string, ...args: string[]],
    options?: CancelOptions,
  ): Promise<string> {
    const { stdout } = await completeSystemdProgram(
      'systemctl',
      [...this.#selection, ...UNATTENDED, ...args],
      this.#options,
      {},
      options,
    );
    return stdout;
  }
}
