import { hash, randomUUID } from 'node:crypto';
import { basename, dirname, join, posix } from 'node:path';

import { isMissingFileError } from '@zukhruf/fs';

import { namesIn } from './disk-names.ts';
import type { RelativePath } from './stage.ts';

// The hash is that of the name that the entry had. The name itself could make
// the held name longer than a file system allows.
const heldName = /^\.prune-[\da-f-]{36}-(?<origin>[\da-f]{64})$/;

function originalNameHash(name: string): string {
  return heldName.exec(name)?.groups?.['origin'] ?? hash('sha256', name);
}

/**
 * A new path beside the entry, for a prune to hold it under (ADR 0013, point
 * 13). A held file that is taken again still says which name it had first.
 */
export function heldPath(entry: string): string {
  return join(
    dirname(entry),
    `.prune-${randomUUID()}-${originalNameHash(basename(entry))}`,
  );
}

/** Whether a prune gave the file, or a folder that it is in, its name. */
export function isHeld(path: RelativePath): boolean {
  return path.split('/').some((name) => heldName.test(name));
}

/** The paths of the held files, by recorded path. One with none is not in it. */
export type HeldPaths = ReadonlyMap<RelativePath, readonly RelativePath[]>;

/** What killed and failed prunes left in the folders under a root. */
export class HeldFiles {
  readonly #root: string;
  // The held names of each folder that was asked for, read once.
  readonly #names = new Map<string, readonly string[]>();

  constructor(root: string) {
    this.#root = root;
  }

  /** The paths under which the file of a recorded path is held. */
  async of(path: RelativePath): Promise<RelativePath[]> {
    const folder = posix.dirname(path);
    let names = this.#names.get(folder);
    if (names === undefined) {
      names = await this.#read(folder);
      this.#names.set(folder, names);
    }
    const origin = originalNameHash(posix.basename(path));
    return names
      .filter((name) => originalNameHash(name) === origin)
      .map((name) => posix.join(folder, name));
  }

  /** The same for many recorded paths. */
  async ofEach(paths: Iterable<RelativePath>): Promise<HeldPaths> {
    const held = new Map<RelativePath, readonly RelativePath[]>();
    for (const path of paths) {
      const files = await this.of(path);
      if (files.length > 0) held.set(path, files);
    }
    return held;
  }

  async #read(folder: string): Promise<string[]> {
    try {
      const names = await namesIn(join(this.#root, folder));
      // A held name is ASCII.
      return names
        .flatMap((name) => (name.kind === 'text' ? [name.text] : []))
        .filter((name) => heldName.test(name))
        .sort();
    } catch (error) {
      if (isMissingFileError(error)) return [];
      throw error;
    }
  }
}
