import { readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import type { Clock } from '@zukhruf/async';
import { PresenceGroup, atomicWrite, isErrno, patiently } from '@zukhruf/fs';

import { isRecord } from '../../shared/is-record.ts';

/** What a session writes in its record. No step of the lock store reads `processId`: it is for a person who reads the directory. */
interface SessionRecordContent {
  leaseDuration: number;
  processId: number;
}

/**
 * The folder `sessions` of a socket store's directory: one record for each
 * live store, and the presence group that the stores join (ADR 0033). A
 * session joins, with the file `<id>.presence`, before its record `<id>.json`
 * appears, and leaves only after the record is gone. So a record whose session
 * is no member belongs to a session that stopped, and that session never comes
 * back: its id is new for each store.
 */
export class SessionDirectory {
  readonly #path: string;
  readonly #running: PresenceGroup;
  readonly #clock: Clock;

  constructor(directory: string, clock: Clock) {
    this.#path = join(directory, 'sessions');
    this.#running = new PresenceGroup(this.#path);
    this.#clock = clock;
  }

  /**
   * Joins as `session`, then writes its record. Disposing the result deletes
   * the record, then leaves, so the presence outlasts the record. A record that
   * cannot be deleted still ends the presence. A second disposal does nothing.
   */
  async record(
    session: string,
    leaseDuration: number,
  ): Promise<AsyncDisposable> {
    const clock = this.#clock;
    const path = this.#recordPath(session);
    const content: SessionRecordContent = {
      leaseDuration,
      processId: process.pid,
    };
    await using recording = new AsyncDisposableStack();
    recording.use(await this.#running.join(session, { clock }));
    await atomicWrite(path, JSON.stringify(content), { clock });
    recording.defer(() => deleteFile(path, clock));
    return recording.move();
  }

  /**
   * The listing of a recovery: each recorded session that still runs, with
   * its lease duration. `own` is the session of the lock server, which lives,
   * so it is not asked for. It deletes the files of each session that stopped,
   * also of one that has no record.
   */
  async recover(own: string): Promise<Map<string, number>> {
    const recovering = new Map<string, number>();
    for (const session of await this.#recorded()) {
      if (session !== own && !this.#running.has(session)) {
        await deleteFile(this.#recordPath(session), this.#clock);
        continue;
      }
      const leaseDuration = await this.#leaseDuration(session);
      if (leaseDuration !== undefined) recovering.set(session, leaseDuration);
    }
    await this.#running.sweep({ clock: this.#clock });
    return recovering;
  }

  /**
   * Whether `session` stopped: its presence is free. Then its record and its
   * presence file are deleted. A frozen session still holds its presence.
   */
  async endIfStopped(session: string): Promise<boolean> {
    if (this.#running.has(session)) return false;
    await deleteFile(this.#recordPath(session), this.#clock);
    await this.#running.sweep({ clock: this.#clock });
    return true;
  }

  #recordPath(session: string) {
    return join(this.#path, `${session}.json`);
  }

  /** The id of each session that has a record. Drafts of `atomicWrite` are no records. */
  async #recorded(): Promise<string[]> {
    try {
      return (await readdir(this.#path))
        .filter((name) => /^[^.]+\.json$/.test(name))
        .map((name) => name.slice(0, -'.json'.length));
    } catch (error) {
      // No store recorded a session in this directory yet.
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    }
  }

  /** `undefined` when the record is gone: its session was disposed since the listing, and holds no key. */
  async #leaseDuration(session: string): Promise<number | undefined> {
    const path = this.#recordPath(session);
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined;
      throw error;
    }
    const content: unknown = JSON.parse(text);
    if (
      !isRecord(content) ||
      typeof content.leaseDuration !== 'number' ||
      !(content.leaseDuration > 0)
    ) {
      throw new Error(
        `The session record ${JSON.stringify(path)} has no lease duration. Another program wrote it. Stop every process that uses this lock directory, then delete the folder "sessions".`,
      );
    }
    return content.leaseDuration;
  }
}

/** Deletes `path`, trying again for a limited time while Windows refuses. A file that is gone already is no fault: a recovery deletes the files of a session that it found stopped. */
async function deleteFile(path: string, clock: Clock): Promise<void> {
  try {
    await patiently(() => unlink(path), { clock });
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
  }
}
