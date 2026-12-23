import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Clock } from '@zukhruf/async';

import { isErrno } from './errno.ts';
import { Presence } from './presence.ts';
import { assertValidFileName, isValidFileName } from './valid-name.ts';

const suffix = '.presence';

/**
 * A group of members that run: a folder with a `Presence` for each member, in
 * the file `<name>.presence` (ADR 0019). Other files in the folder are left
 * alone. A name that cannot be the name of one file is refused with a
 * `TypeError`.
 *
 * Join before the member leaves anything behind. To clean up, ask which names
 * ended, delete what they left, then sweep.
 */
export class PresenceGroup {
  readonly #folder: string;

  /** The members have their files in `folder`, which the first join creates. */
  constructor(folder: string) {
    this.#folder = folder;
  }

  /**
   * Joins as `name`, which no member had before. The member stays until it is
   * disposed, or until its process ends, however it ends. Rejects when another
   * handle still holds the file of the name after 1 second on `clock`.
   */
  async join(
    name: string,
    { clock }: { clock: Clock },
  ): Promise<AsyncDisposable> {
    const path = this.#pathOf(name);
    await mkdir(this.#folder, { recursive: true });
    const presence = await Presence.open(path, { clock });
    if (!presence) {
      throw new Error(
        `The name ${JSON.stringify(name)} cannot join: another handle holds its presence ${JSON.stringify(path)}. Join with a name that no member had before.`,
      );
    }
    const member = new AsyncDisposableStack();
    member.defer(() => presence.remove({ clock }));
    return member;
  }

  /** Whether the member `name` still runs. A name with no file does not. */
  has(name: string): boolean {
    return Presence.check(this.#pathOf(name)) === 'present';
  }

  /** The names of the members that still run. */
  async members(): Promise<string[]> {
    return (await this.#names()).filter((name) => this.has(name));
  }

  /**
   * Deletes the file of each member that ended, and never one that runs.
   * Rejects at the first file that it cannot delete.
   */
  async sweep({ clock }: { clock: Clock }): Promise<void> {
    for (const name of await this.#names()) {
      await Presence.removeIfEnded(this.#pathOf(name), { clock });
    }
  }

  #pathOf(name: string): string {
    assertValidFileName(name, suffix);
    return join(this.#folder, `${name}${suffix}`);
  }

  /** The names that have a file: of members that run and of members that ended. */
  async #names(): Promise<string[]> {
    try {
      const entries = await readdir(this.#folder, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
        .map((entry) => entry.name.slice(0, -suffix.length))
        .filter((name) => isValidFileName(name, suffix));
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
  }
}
