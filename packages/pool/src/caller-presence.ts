import { mkdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import type { Clock } from '@zukhruf/async';
import { Presence } from '@zukhruf/fs';

/**
 * The presence file of one caller of a store:
 * `<store>.callers/<last part of the address>.presence`. The address is the
 * caller's pipe, which each of its jobs carries, so an owner that read a job
 * knows the file. A recorded copy of the ListenerPresenceFile of
 * `@zukhruf/sqlite-notify` (docs/copied-code.md).
 */
export class CallerPresenceFile {
  readonly #path: string;

  /** `store` is the path of the store's file; `address` is the caller's pipe. */
  constructor(store: string, address: string) {
    this.#path = `${store}.callers/${basename(address)}.presence`;
  }

  /**
   * Takes the presence of a new caller. Its address is new, so no other
   * program knows the file yet, but a check or a deleter can hold its lock for
   * a moment, which `Presence.open` waits out on `clock`. A lock that an owner
   * holds fails the take.
   */
  async take(clock: Clock): Promise<CallerPresence> {
    await mkdir(dirname(this.#path), { recursive: true });
    const presence = await Presence.open(this.#path, { clock });
    if (!presence) {
      throw new Error(
        `The presence file ${JSON.stringify(this.#path)} is locked already, but it belongs to one caller only. Another program opened it.`,
      );
    }
    return new CallerPresence(presence, clock);
  }

  /** Whether the caller lives. A caller that ended removed its file after its pipe closed, so a missing file is a gone caller too. */
  lives(): boolean {
    return Presence.check(this.#path) === 'present';
  }

  /** Deletes the file of a gone caller, while it holds its lock. */
  async removeIfEnded(clock: Clock): Promise<void> {
    await Presence.removeIfEnded(this.#path, { clock });
  }
}

/**
 * A caller's presence: the `Presence` of `@zukhruf/fs` on its own file beside
 * the store, held from before its Pool serves its pipe until after the pipe
 * closes. The kernel frees the lock when the caller's process stops, however
 * it stops. So an owner whose connect is refused knows from the presence
 * whether the caller is gone or only accepts nothing now (#5424). A recorded
 * copy of the ListenerPresence of `@zukhruf/sqlite-notify`
 * (docs/copied-code.md).
 */
export class CallerPresence {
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
