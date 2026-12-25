import { unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { type Clock, delay } from '@zukhruf/async';
import { DeniedError, UnavailableError } from '@zukhruf/sqlite-open';

import { isErrno } from './errno.ts';
import { FileLock } from './file-lock.ts';
import { FileStamp } from './file-stamp.ts';
import { PATIENCE, PATIENCE_BACKOFF, patiently } from './patiently.ts';

/**
 * A presence tells other processes that its owner still runs: the owner holds
 * the `FileLock` of a file of its own while it lives, and the kernel frees it
 * when the owner stops, however it stops (ADR 0007). The names come from
 * FreeBSD `pidfile(3)`: `pidfile_open`, `pidfile_remove` and `pidfile_close`.
 *
 * Give each owner a path of its own. Open the file only through `Presence`:
 * on Unix, the close of another descriptor of the file drops the lock.
 */
export class Presence implements Disposable {
  /** The file of the presence. */
  readonly path: string;
  /** Holds the lock until the presence ends. */
  readonly #held: DisposableStack;

  private constructor(path: string, held: DisposableStack) {
    this.path = path;
    this.#held = held;
  }

  /**
   * Opens the file at `path`, creates it when it is absent, and takes its lock.
   * Returns `undefined` when another owner or a deleter holds the lock, and
   * when a read of the file stays open for more than about 100 ms, which blocks
   * the event loop for that time. When the lock is on a file that a deleter
   * removed from the path meanwhile, it opens the new file and tries again.
   */
  static tryOpen(path: string): Presence | undefined {
    for (;;) {
      using opened = new DisposableStack();
      const lock = opened.use(FileLock.open(path));
      if (!lock.tryLock()) return undefined;
      // A deleter that held the lock before this one deleted the file, so the
      // lock is on a file that no reader finds. A check in the process that
      // holds the lock answers locked, and keeps the lock.
      if (FileLock.check(path) === 'locked') {
        return new Presence(path, opened.move());
      }
    }
  }

  /**
   * Opens the file at `path` as `tryOpen` does, and waits out a deleter that
   * holds the lock for a moment and a read of the file that stays open. It
   * tries again on `clock` for at most 1 second, as `removeIfEnded` does. After
   * that, it resolves `undefined` while an owner holds the lock, and throws
   * when the file is free but a read of it is still open: a process that is
   * stopped in a `check`, for example.
   */
  static async open(
    path: string,
    { clock }: { clock: Clock },
  ): Promise<Presence | undefined> {
    const started = clock.performance.now();
    for (let attempt = 0; ; attempt++) {
      const presence = Presence.tryOpen(path);
      if (presence) return presence;
      if (clock.performance.now() - started > PATIENCE) {
        if (Presence.check(path) === 'present') return undefined;
        throw new Error(
          `The presence ${JSON.stringify(path)} is free, but another process kept a read of its file open for 1 second, so it cannot be opened.`,
        );
      }
      await delay(PATIENCE_BACKOFF.duration(attempt), {
        clock,
        signal: undefined,
      });
    }
  }

  /**
   * Whether the owner of the presence at `path` still runs. It reads the file
   * one time, never creates it, and never takes the lock. The answer can be old
   * when you use it.
   */
  static check(path: string): 'present' | 'ended' | 'missing' {
    for (;;) {
      const before = stampOf(path);
      try {
        const state = FileLock.check(path);
        if (state === 'locked') return 'present';
        if (state === 'unlocked') return 'ended';
        return 'missing';
      } catch (error) {
        // A file that is removed or made during the open reads as one that
        // cannot be opened, so the path decides: no file, a new file to check
        // again, or the same file, whose error is true.
        if (!(error instanceof UnavailableError)) throw error;
        const after = stampOf(path);
        if (after.modifiedAt === undefined) return 'missing';
        if (after.equals(before)) throw error;
      }
    }
  }

  /**
   * Deletes the file of a presence that ended, while it holds its lock, and
   * never creates the file. An owner, another deleter, or a read of the file
   * that stays open can refuse the lock; `check` tells the read from the other
   * two. A read is waited out on `clock` for at most 1 second, as `patiently`
   * waits, and then it throws. It resolves `'present'` while an owner or
   * another deleter holds the lock, and `'missing'` when the file is not there.
   */
  static async removeIfEnded(
    path: string,
    { clock }: { clock: Clock },
  ): Promise<'removed' | 'present' | 'missing'> {
    const started = clock.performance.now();
    for (let attempt = 0; ; attempt++) {
      const before = stampOf(path);
      if (before.modifiedAt === undefined) return 'missing';
      const ended = Presence.#lockExisting(path, before);
      // The lock can be on a file that another deleter removed from the path
      // meanwhile, while a new owner holds a new file there. The path named one
      // file from before the open until now only when its stamp is the same.
      if (ended && stampOf(path).equals(before)) {
        await ended.remove({ clock });
        return 'removed';
      }
      const state = Presence.check(path);
      ended?.[Symbol.dispose]();
      if (state === 'missing' || (!ended && state === 'present')) return state;
      if (clock.performance.now() - started > PATIENCE) {
        throw new Error(
          `The presence ${JSON.stringify(path)} has ended, but another process kept a read of its file open for 1 second, so its file stays.`,
        );
      }
      await delay(PATIENCE_BACKOFF.duration(attempt), {
        clock,
        signal: undefined,
      });
    }
  }

  /**
   * The presence of the file at `path` when its lock is free. `undefined` when
   * another handle holds the lock, or the file cannot be opened, or a new file
   * took the place of the one with the stamp `before`.
   */
  static #lockExisting(path: string, before: FileStamp): Presence | undefined {
    using opened = new DisposableStack();
    let lock: FileLock;
    try {
      // SQLite opens a URI with mode=rw to read and write, and never creates
      // the file (https://sqlite.org/uri.html#urimode). The open of a URI
      // cannot tell a missing file from a denied one, so `check` tells it.
      lock = opened.use(FileLock.open(`${pathToFileURL(path).href}?mode=rw`));
    } catch (error) {
      if (error instanceof UnavailableError) return undefined;
      throw error;
    }
    let locked: boolean;
    try {
      locked = lock.tryLock();
    } catch (error) {
      if (!(error instanceof DeniedError)) throw error;
      // SQLite opens a file that it could not open to write a second time,
      // read-only, which looks denied when a new file came between the two.
      if (!stampOf(path).equals(before)) return undefined;
      // The error names the URI of the open; the caller passed the path.
      throw new DeniedError(path, error);
    }
    if (!locked) return undefined;
    return new Presence(path, opened.move());
  }

  /**
   * Ends the presence and deletes its file. On Unix it deletes the file while it
   * holds the lock, then frees the lock, as `pidfile_remove(3)` does: a process
   * that opened the file to lock it then never holds a lock on a file that is
   * gone. On Windows a file that a handle keeps open cannot be deleted, so it
   * frees the lock first, then deletes the file. A refusal while another handle
   * holds the lock leaves the file to that handle; a refusal for a moment is
   * tried again on `clock` for at most 1 second (`patiently`).
   */
  async remove({ clock }: { clock: Clock }): Promise<void> {
    using held = this.#end();
    if (process.platform !== 'win32') {
      await unlinkIfPresent(this.path);
      return;
    }
    held.dispose();
    await patiently(
      async () => {
        try {
          await unlinkIfPresent(this.path);
        } catch (error) {
          if (FileLock.check(this.path) === 'locked') return;
          throw error;
        }
      },
      { clock },
    );
  }

  /** Ends the presence and keeps the file, as `pidfile_close(3)` does. A second disposal does nothing. */
  [Symbol.dispose](): void {
    this.#held.dispose();
  }

  #end(): DisposableStack {
    if (this.#held.disposed) {
      throw new Error(
        `The presence ${JSON.stringify(this.path)} has ended already, so it cannot remove its file.`,
      );
    }
    return this.#held.move();
  }
}

/** The stamp of the file at `path`. A folder that the process may not search fails as an open of the file does. */
function stampOf(path: string): FileStamp {
  try {
    return FileStamp.readSync(path);
  } catch (error) {
    throw UnavailableError.from(path, error) ?? error;
  }
}

/** A file that somebody deleted by hand is no fault: the presence is gone either way. */
async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
  }
}
