import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { containsPath } from '@zukhruf/fs';

/**
 * Files that a write streams beside their paths and moves onto them together
 * once each is whole, so a write that fails leaves every path as it was, and
 * a file can be written from the rows of the file it replaces. Disposing
 * removes each draft that no `commit` moved, and each empty folder made for one.
 */
export class Drafts implements AsyncDisposable {
  readonly #paths = new Map<string, string>();
  /** Each folder that a draft needed and that was not there. */
  readonly #folders: string[] = [];

  async write(
    path: string,
    text: AsyncIterable<string> | Iterable<string>,
  ): Promise<void> {
    await pipeline(text, createWriteStream(await this.draft(path)));
  }

  /** The draft of the path, which a writer that takes a file name writes and `commit` moves onto the path. */
  async draft(path: string): Promise<string> {
    const draft = `${path}.${randomUUID()}.tmp`;
    const folder = dirname(path);
    const made = await mkdir(folder, { recursive: true });
    if (made !== undefined)
      for (let at = folder; containsPath(made, at); at = dirname(at))
        this.#folders.push(at);
    this.#paths.set(draft, path);
    return draft;
  }

  async commit(): Promise<void> {
    for (const [draft, path] of this.#paths) {
      await rename(draft, path);
      this.#paths.delete(draft);
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await Promise.all(
      [...this.#paths.keys()].map((draft) => rm(draft, { force: true })),
    );
    // A folder before the one that holds it.
    for (const folder of this.#folders.toSorted((a, b) => b.length - a.length))
      await removeIfEmpty(folder);
  }
}

// A folder that holds the files of a commit, or of another process, stays. So
// does one that cannot be removed: an error here would take the place of the
// error of the write, as a SuppressedError.
async function removeIfEmpty(folder: string): Promise<void> {
  await Promise.allSettled([rmdir(folder)]);
}
