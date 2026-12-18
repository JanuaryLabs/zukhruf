import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { Clock } from '@zukhruf/async';
import { Presence } from '@zukhruf/fs';

/**
 * The presence file of one listener of a database:
 * `<database>.listeners/<id>.presence` (ADR 0011). The id is the key of the
 * listener's row, so a sender that read the row knows the file.
 */
export class ListenerPresenceFile {
  readonly #path: string;

  /** `database` is the path of the database file; `id` is the listener's. */
  constructor(database: string, id: string) {
    this.#path = `${database}.listeners/${id}.presence`;
  }

  /**
   * Takes the presence of a new listener. Its id is new, so no other program
   * knows the file yet, but a check or a deleter can hold its lock for a
   * moment, which `Presence.open` waits out on `clock`. A lock that an owner
   * holds fails the take.
   */
  async take(clock: Clock): Promise<ListenerPresence> {
    await mkdir(dirname(this.#path), { recursive: true });
    const presence = await Presence.open(this.#path, { clock });
    if (!presence) {
      throw new Error(
        `The presence file ${JSON.stringify(this.#path)} is locked already, but it belongs to one listener only. Another program opened it.`,
      );
    }
    return new ListenerPresence(presence, clock);
  }

  /** Whether the listener lives. A listener that ended removed its file after its row, so a missing file is a dead listener too. */
  lives(): boolean {
    return Presence.check(this.#path) === 'present';
  }

  /** Deletes the file of a dead listener, while it holds its lock. */
  async removeIfEnded(clock: Clock): Promise<void> {
    await Presence.removeIfEnded(this.#path, { clock });
  }
}

/**
 * A listener's presence: the `Presence` of `@zukhruf/fs` on its own file
 * beside the database, held from before its row is inserted until after its
 * row is removed (ADR 0011). The kernel frees the lock when the listener's
 * process stops, however it stops. So a sender whose connect is refused knows
 * from the presence whether the listener is dead or only accepts nothing now.
 */
export class ListenerPresence {
  readonly #presence: Presence;
  readonly #clock: Clock;

  constructor(presence: Presence, clock: Clock) {
    this.#presence = presence;
    this.#clock = clock;
  }

  /** Ends the presence and deletes its file (`Presence.remove`). */
  async end(): Promise<void> {
    await this.#presence.remove({ clock: this.#clock });
  }
}
