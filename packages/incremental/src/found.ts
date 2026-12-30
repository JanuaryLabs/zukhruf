import {
  type FileHandle,
  constants,
  link,
  lstat,
  open,
  rename,
  stat,
  symlink,
  unlink,
} from 'node:fs/promises';
import { dirname } from 'node:path';

import { isErrno, isMissingFileError } from '@zukhruf/fs';

import { linkText, realPath } from './disk-names.ts';
import { streamFingerprint } from './fingerprint.ts';
import { heldPath } from './held-files.ts';
import { isUnresolvable, kindAt } from './location.ts';

/** What a prune read at a recorded path, and the deletion of exactly that. */
export interface Found extends AsyncDisposable {
  /** That of its bytes; undefined when no bytes can be read. */
  readonly fingerprint: string | undefined;
  /** False when the path holds something else by now, which then stays there. */
  remove(): Promise<boolean>;
}

/** A file, or a link that leads to one, held open from its read to its deletion. */
export class FoundFile implements Found {
  readonly fingerprint: string;
  readonly #entry: string;
  readonly #handle: FileHandle;
  readonly #identity: string;

  constructor(options: {
    readonly entry: string;
    readonly handle: FileHandle;
    readonly identity: string;
    readonly fingerprint: string;
  }) {
    this.fingerprint = options.fingerprint;
    this.#entry = options.entry;
    this.#handle = options.handle;
    this.#identity = options.identity;
  }

  // The open handle keeps the inode, so no new file can have its number.
  remove(): Promise<boolean> {
    return removeIf(
      this.#entry,
      async (held) =>
        statIdentity(await stat(held, { bigint: true })) === this.#identity,
    );
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.#handle.close();
  }
}

/** A link that leads to no file: its target is gone or is another kind, or it cannot be followed. */
export class DanglingLink implements Found {
  readonly fingerprint: string | undefined;
  readonly #entry: string;
  readonly #text: Buffer;

  /** `fingerprint` is that of the target, when this prune deleted it. */
  constructor(options: {
    readonly entry: string;
    // Its bytes: a string makes two texts that are not UTF-8 look the same.
    readonly text: Buffer;
    readonly fingerprint: string | undefined;
  }) {
    this.fingerprint = options.fingerprint;
    this.#entry = options.entry;
    this.#text = options.text;
  }

  remove(): Promise<boolean> {
    return removeIf(
      this.#entry,
      async (held) =>
        (await lstat(held)).isSymbolicLink() &&
        (await linkText(held)).bytes.equals(this.#text),
    );
  }

  // It holds nothing open.
  [Symbol.asyncDispose](): Promise<void> {
    return Promise.resolve();
  }
}

// The stat data that a rename keeps and a write changes, as Git's index
// compares it. A rename changes the change time, so it is no part of this.
function statIdentity(stats: {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
}): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}`;
}

/**
 * Takes the entry first and decides on what it took (ADR 0013, point 13). The
 * rename gives the entry a name that nothing else has, in the folder that it is
 * in, so the check and the deletion can only reach that entry: when a folder of
 * the path leads elsewhere by then, nothing there has the name.
 */
export async function removeIf(
  entry: string,
  isDecided: (held: string) => Promise<boolean>,
): Promise<boolean> {
  const folder = dirname(entry);
  const held = heldPath(entry);
  try {
    await rename(entry, held);
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
  let decided = false;
  try {
    // `entry` is a real path. When its folder has another one now, the rename
    // went through a link.
    const real = await realPath(folder);
    decided =
      real.kind === 'text' && real.text === folder && (await isDecided(held));
  } catch (error) {
    // Such as a link that leads to nothing by now.
    if (!isUnresolvable(error)) throw error;
  } finally {
    if (!decided) await putBack(held, entry);
  }
  if (decided) await unlink(held);
  return decided;
}

// Never replaces what is at the path by now: a link, hard or symbolic, fails
// with EEXIST, whose message has both names. No system links a folder, and a
// rename of one replaces no file and no folder that holds something.
async function putBack(held: string, entry: string): Promise<void> {
  const stats = await lstat(held);
  if (stats.isDirectory()) {
    await rename(held, entry);
    return;
  }
  // link() of macOS follows a symbolic link, so that one is made again.
  if (stats.isSymbolicLink())
    await symlink((await linkText(held)).bytes, entry);
  else await link(held, entry);
  await unlink(held);
}

async function readFile(entry: string): Promise<FoundFile | undefined> {
  await using stack = new AsyncDisposableStack();
  // Without O_NONBLOCK, the open of a named pipe waits for a writer.
  const handle = stack.use(
    await open(entry, constants.O_RDONLY | constants.O_NONBLOCK),
  );
  const stats = await handle.stat({ bigint: true });
  if (!stats.isFile()) return undefined;
  const fingerprint = await streamFingerprint(
    handle.createReadStream({ autoClose: false }),
  );
  // The found file closes the handle.
  stack.move();
  const identity = statIdentity(stats);
  return new FoundFile({ entry, handle, identity, fingerprint });
}

/** The text of a link; undefined when something else took its place. */
async function linkBytes(entry: string): Promise<Buffer | undefined> {
  try {
    return (await linkText(entry)).bytes;
  } catch (error) {
    if (isErrno(error, 'EINVAL')) return undefined;
    throw error;
  }
}

/** What is at a real path, or undefined when it is no file and no link, or changes during the look. */
export async function find(
  entry: string,
  deletedTarget: (entry: string) => Promise<string | undefined>,
): Promise<Found | undefined> {
  // The kind comes before the open, as in `index_path` of Git: to open a pipe
  // takes the message of a program that waits for a reader.
  try {
    const stats = await lstat(entry);
    if (stats.isSymbolicLink()) {
      if ((await kindAt(entry)) !== 'file') {
        const text = await linkBytes(entry);
        if (text === undefined) return undefined;
        return new DanglingLink({
          entry,
          text,
          fingerprint: await deletedTarget(entry),
        });
      }
    } else if (!stats.isFile()) return undefined;
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
  try {
    return await readFile(entry);
  } catch (error) {
    // The kind decides, not the code: a mount can refuse a file with any code,
    // and `EACCES` can be that of the file or of a folder on the way to it.
    // An open that found nothing says that the path changed.
    if (!isMissingFileError(error) && (await kindAt(entry)) === 'file')
      throw error;
    return undefined;
  }
}
