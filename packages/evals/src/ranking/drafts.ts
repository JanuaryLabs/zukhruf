import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * Files that a write streams beside their paths and moves onto them together
 * once each is whole, so a write that fails leaves every path as it was, and
 * a file can be written from the rows of the file it replaces. Disposing
 * removes each draft that no `commit` moved.
 */
export class Drafts implements AsyncDisposable {
  readonly #paths = new Map<string, string>();

  async write(
    path: string,
    text: AsyncIterable<string> | Iterable<string>,
  ): Promise<void> {
    await pipeline(text, createWriteStream(await this.draft(path)));
  }

  /** The draft of the path, which a writer that takes a file name writes and `commit` moves onto the path. */
  async draft(path: string): Promise<string> {
    const draft = `${path}.${randomUUID()}.tmp`;
    await mkdir(dirname(path), { recursive: true });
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
  }
}
