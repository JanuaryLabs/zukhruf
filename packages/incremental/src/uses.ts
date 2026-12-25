import type { BigIntStats } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isMissingFileError } from '@zukhruf/fs';

import {
  type DiskName,
  below,
  folderOfPath,
  isAbsolute,
  keyOf,
  lastPart,
  linkText,
  named,
  onDisk,
  requireText,
} from './disk-names.ts';
import { FileIdentityError } from './file-identity-error.ts';
import type { HeldPaths } from './held-files.ts';
import { type Location, isUnresolvable } from './location.ts';

// ADR 0013, point 9: a file is in use when the way of a use meets it. The disk
// resolves each folder, and nothing here compares or shortens a path as text. A
// way is followed as bytes, so a name on it need not be UTF-8.

/** A path that a stage which stays needs. An output can be a folder of files. */
export type Use = {
  readonly by: string;
  readonly kind: 'output' | 'file';
  /** An absolute path. */
  readonly path: string;
};

/** What the way of a use must meet for the use to need one file. */
export type Marks = {
  readonly any: readonly string[];
  /** The name that the lock records, by its exact letters. */
  readonly recordedName: string;
};

// What a path meets on the disk, followed one link at a time.
type Way = {
  readonly names: ReadonlySet<string>;
  readonly files: ReadonlySet<string>;
  /** Each name where nothing is, by its exact letters. */
  readonly emptyNames: ReadonlySet<string>;
};

// The held files that had a name.
type HeldByName = ReadonlyMap<string, readonly DiskName[]>;

/** What the stages that stay use, read once before the first deletion. */
export class Uses {
  // The first stage by name whose use meets a mark.
  readonly #users: ReadonlyMap<string, string>;
  readonly #held: HeldByName;
  readonly #folders: Folders;

  constructor(options: {
    readonly users: ReadonlyMap<string, string>;
    readonly held: HeldByName;
    readonly folders: Folders;
  }) {
    this.#users = options.users;
    this.#held = options.held;
    this.#folders = options.folders;
  }

  /** The marks of a file on the disk, or undefined when it is gone by now. */
  async marksOf(
    location: Location,
    recordedName: string,
  ): Promise<Marks | undefined> {
    const entry = named(location.entry);
    const recorded = named(recordedName);
    const folder = await this.#folders.identityAt(folderOfPath(entry));
    const itself = await statsOfEntry(entry);
    if (folder === undefined || itself === undefined) return undefined;
    const any = [
      nameMark(folder, lastPart(entry)),
      nameMark(folder, recorded),
      identityOf(itself, entry),
    ];
    try {
      any.push(identityOf(await stat(onDisk(entry), { bigint: true }), entry));
    } catch (error) {
      if (!isUnresolvable(error)) throw error;
    }
    for (const above of [
      ...withFoldersAbove(folderOfPath(entry)),
      ...withFoldersAbove(named(location.targetFolder)),
    ]) {
      const identity = await this.#folders.identityAt(above);
      if (identity === undefined) return undefined;
      any.push(insideMark(identity));
    }
    return { any, recordedName: exactName(folder, recorded) };
  }

  /** The first stage by name that uses the file with these marks. */
  firstUserOf({ any }: Marks): string | undefined {
    return any
      .flatMap((mark) => this.#users.get(mark) ?? [])
      .sort()
      .at(0);
  }

  /** The names where the way of a path finds nothing. */
  async emptyNamesFrom(path: string): Promise<ReadonlySet<string>> {
    return (await follow(named(path), this.#held, this.#folders)).emptyNames;
  }
}

export async function readUses(
  root: string,
  uses: Iterable<Use>,
  heldPaths: HeldPaths,
): Promise<Uses> {
  const folders = new Folders();
  const held = await heldByName(root, heldPaths, folders);
  const users = new Map<string, string>();
  for (const { by, kind, path } of uses) {
    const { names, files } = await follow(named(path), held, folders);
    const met = [...names, ...files];
    if (kind === 'output') met.push(...[...files].map(insideMark));
    for (const mark of met) {
      const first = users.get(mark);
      if (first === undefined || by < first) users.set(mark, by);
    }
  }
  return new Uses({ users, held, folders });
}

// The identity of each folder, read once: a prune changes no folder.
class Folders {
  readonly #identities = new Map<string, string>();

  async identityAt(path: DiskName): Promise<string | undefined> {
    const key = keyOf(path);
    const known = this.#identities.get(key);
    if (known !== undefined) return known;
    const identity = await identityAt(path);
    if (identity !== undefined) this.#identities.set(key, identity);
    return identity;
  }
}

async function follow(
  start: DiskName,
  held: HeldByName,
  folders: Folders,
): Promise<Way> {
  const names = new Set<string>();
  const files = new Set<string>();
  const emptyNames = new Set<string>();
  // By the exact letters: where case counts, a link `x` can lead to `X`.
  const seen = new Set<string>();
  const ahead = [start];
  for (const path of ahead) {
    const folder = await folders.identityAt(folderOfPath(path));
    if (folder === undefined) continue;
    const exact = exactName(folder, lastPart(path));
    if (seen.has(exact)) continue;
    seen.add(exact);
    const name = nameMark(folder, lastPart(path));
    names.add(name);
    const entry = await statsOfEntry(path);
    if (entry === undefined) {
      emptyNames.add(exact);
      ahead.push(...(held.get(name) ?? []));
      continue;
    }
    files.add(identityOf(entry, path));
    if (!entry.isSymbolicLink()) continue;
    // The system refuses a loop of links with ELOOP; `seen` would hide it.
    await stat(onDisk(path), { throwIfNoEntry: false });
    const target = await linkText(onDisk(path));
    ahead.push(isAbsolute(target) ? target : below(folderOfPath(path), target));
  }
  return { names, files, emptyNames };
}

async function heldByName(
  root: string,
  held: HeldPaths,
  folders: Folders,
): Promise<HeldByName> {
  const files = new Map<string, readonly DiskName[]>();
  for (const [path, places] of held) {
    const recorded = named(join(root, path));
    const folder = await folders.identityAt(folderOfPath(recorded));
    if (folder === undefined) continue;
    const name = nameMark(folder, lastPart(recorded));
    files.set(name, [
      ...(files.get(name) ?? []),
      ...places.map((place) => named(join(root, place))),
    ]);
  }
  return files;
}

function* withFoldersAbove(folder: DiskName): Generator<DiskName> {
  yield folder;
  const above = folderOfPath(folder);
  if (!above.bytes.equals(folder.bytes)) yield* withFoldersAbove(above);
}

// The mark of each file in a folder, at any depth.
function insideMark(folder: string): string {
  return `inside ${folder}`;
}

// No name has a "/", so the mark of one that is not UTF-8 is no other's.
function exactName(folder: string, name: DiskName): string {
  return name.kind === 'text'
    ? `${folder}/${name.text}`
    : `${folder}//${name.bytes.toHex()}`;
}

// A disk can take two spellings for one name, so this joins at least those that
// such a disk joins: it ignores case, the Unicode form, and the characters that
// show nothing. A wrong match keeps a file, and a missed one deletes it. A name
// that is not UTF-8 has one spelling, its bytes, as ext4 takes it.
function nameMark(folder: string, name: DiskName): string {
  if (name.kind === 'not-utf8') return exactName(folder, name);
  const spelling = name.text
    // Node writes a lone surrogate as U+FFFD, so the two are one name.
    .toWellFormed()
    .replaceAll(/\p{Default_Ignorable_Code_Point}/gu, '')
    .toLowerCase()
    .toUpperCase()
    .normalize();
  return `${folder}/${spelling}`;
}

// The identity of the file or folder that a path leads to.
async function identityAt(path: DiskName): Promise<string | undefined> {
  const stats = await stat(onDisk(path), {
    bigint: true,
    throwIfNoEntry: false,
  });
  return stats === undefined ? undefined : identityOf(stats, path);
}

// `lstat` of node:fs/promises has no `throwIfNoEntry`.
async function statsOfEntry(path: DiskName): Promise<BigIntStats | undefined> {
  try {
    return await lstat(onDisk(path), { bigint: true });
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

// A 0 means that the file system does not know the number, as Node's own
// `fs.cp` takes it.
function identityOf({ dev, ino }: BigIntStats, path: DiskName): string {
  if (dev === 0n || ino === 0n) throw new FileIdentityError(requireText(path));
  return `${dev}:${ino}`;
}
