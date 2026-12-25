import type { BigIntStats } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isMissingFileError } from '@zukhruf/fs';

import {
  type DiskName,
  below,
  entriesIn,
  folderOfPath,
  isAbsolute,
  keyOf,
  lastPart,
  linkText,
  named,
  onDisk,
  realPath,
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
  /** Each link that it goes through in the place of a folder. */
  readonly links: ReadonlySet<string>;
  /** Each folder at a step of it, by its identity. */
  readonly foldersMet: ReadonlyMap<string, DiskName>;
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
    const way = await follow(
      named(path),
      this.#held,
      this.#folders,
      'ends the prune',
    );
    return way.emptyNames;
  }
}

export async function readUses(
  root: string,
  uses: Iterable<Use>,
  heldPaths: HeldPaths,
): Promise<Uses> {
  const folders = new Folders();
  const held = await heldByName(root, heldPaths, folders);
  // Each recorded file is inside these, so a listing would find nothing more.
  const aroundRoot = new Set<string>();
  for (const folder of withFoldersAbove(await realPath(root))) {
    const identity = await folders.identityAt(folder);
    if (identity !== undefined) aroundRoot.add(identity);
  }
  const users = new Map<string, string>();
  for (const { by, kind, path } of uses) {
    const declared = await follow(named(path), held, folders, 'ends the prune');
    const ways =
      kind === 'output'
        ? waysInside(declared, aroundRoot, held, folders)
        : [declared];
    for await (const { names, files, links } of ways) {
      const met = [...names, ...files, ...links];
      if (kind === 'output') met.push(...[...files].map(insideMark));
      for (const mark of met) {
        const first = users.get(mark);
        if (first === undefined || by < first) users.set(mark, by);
      }
    }
  }
  return new Uses({ users, held, folders });
}

// The way of an output, and that of each folder and link in it, at any depth,
// also in a folder that such a link leads to: a reader of the output comes
// there. Each folder is listed once.
async function* waysInside(
  output: Way,
  aroundRoot: ReadonlySet<string>,
  held: HeldByName,
  folders: Folders,
): AsyncGenerator<Way> {
  const listed = new Set(aroundRoot);
  const ahead = [output];
  for (const way of ahead) {
    yield way;
    for (const [identity, folder] of way.foldersMet) {
      if (listed.has(identity)) continue;
      listed.add(identity);
      for (const path of await folders.foldersAndLinksIn(folder, identity))
        ahead.push(await follow(path, held, folders, 'ends the way'));
    }
  }
}

// The identity of each folder, the links on the way to it, and the folders and
// links in it, read once: a prune changes no folder and deletes no link to one.
class Folders {
  readonly #identities = new Map<string, string>();
  readonly #links = new Map<string, ReadonlySet<string>>();
  readonly #foldersAndLinks = new Map<string, readonly DiskName[]>();

  async identityAt(path: DiskName): Promise<string | undefined> {
    const key = keyOf(path);
    const known = this.#identities.get(key);
    if (known !== undefined) return known;
    const identity = await identityAt(path);
    if (identity !== undefined) this.#identities.set(key, identity);
    return identity;
  }

  /**
   * Each link that the disk goes through on the way to a folder, also when only
   * a part of the way is there. A link that leads to no folder is none of them:
   * the system refuses the path there, so the link is in the way of the use.
   */
  async linksTo(path: DiskName): Promise<ReadonlySet<string>> {
    const key = keyOf(path);
    const known = this.#links.get(key);
    if (known !== undefined) return known;
    const links = new Set<string>();
    const above = folderOfPath(path);
    if (!above.bytes.equals(path.bytes))
      for (const link of await this.linksTo(above)) links.add(link);
    const entry = await statsOfEntry(path);
    if (entry?.isSymbolicLink() === true && (await leadsToFolder(path))) {
      links.add(identityOf(entry, path));
      for (const link of await this.linksTo(await followLink(path)))
        links.add(link);
    }
    this.#links.set(key, links);
    return links;
  }

  /**
   * The path of each folder and link in a folder, or none when it is gone by
   * now. Only the names are read once: the system can refuse a link on one way
   * to the folder, with too many links before it, and follow it on another.
   */
  async foldersAndLinksIn(
    folder: DiskName,
    identity: string,
  ): Promise<readonly DiskName[]> {
    const known = this.#foldersAndLinks.get(identity);
    if (known !== undefined) return known.map((name) => below(folder, name));
    try {
      const paths = (await entriesIn(onDisk(folder)))
        .filter(({ entry }) => entry.isDirectory() || entry.isSymbolicLink())
        .map(({ path }) => path);
      this.#foldersAndLinks.set(identity, paths.map(lastPart));
      return paths;
    } catch (error) {
      if (isMissingFileError(error)) return [];
      throw error;
    }
  }
}

// A link that is only found in an output folder can be one that nobody can
// follow, such as a loop. Its way ends there, since no reader comes further.
async function follow(
  start: DiskName,
  held: HeldByName,
  folders: Folders,
  unresolvable: 'ends the prune' | 'ends the way',
): Promise<Way> {
  const names = new Set<string>();
  const files = new Set<string>();
  const links = new Set<string>();
  const foldersMet = new Map<string, DiskName>();
  const emptyNames = new Set<string>();
  // By the exact letters: where case counts, a link `x` can lead to `X`.
  const seen = new Set<string>();
  const next = async (path: DiskName): Promise<readonly DiskName[]> => {
    const folder = await folders.identityAt(folderOfPath(path));
    for (const link of await folders.linksTo(folderOfPath(path)))
      links.add(link);
    if (folder === undefined) return [];
    const exact = exactName(folder, lastPart(path));
    if (seen.has(exact)) return [];
    seen.add(exact);
    const name = nameMark(folder, lastPart(path));
    names.add(name);
    const entry = await statsOfEntry(path);
    if (entry === undefined) {
      emptyNames.add(exact);
      return held.get(name) ?? [];
    }
    const identity = identityOf(entry, path);
    files.add(identity);
    if (entry.isDirectory()) foldersMet.set(identity, path);
    if (!entry.isSymbolicLink()) return [];
    // The system refuses a loop of links with ELOOP; `seen` would hide it. In an
    // output folder `seen` ends the loop: the system can also refuse a legal way
    // of more than 20 links, and the file at its end would go.
    if (unresolvable === 'ends the prune')
      await stat(onDisk(path), { throwIfNoEntry: false });
    return [await followLink(path)];
  };
  const ahead = [start];
  for (const path of ahead) {
    try {
      ahead.push(...(await next(path)));
    } catch (error) {
      if (unresolvable === 'ends the prune' || !isUnresolvable(error))
        throw error;
    }
  }
  return { names, files, links, foldersMet, emptyNames };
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

// The path that a link leads to, one step on.
async function followLink(link: DiskName): Promise<DiskName> {
  const text = await linkText(onDisk(link));
  const target = isAbsolute(text) ? text : below(folderOfPath(link), text);
  // With no "/" at its end, which makes the system follow a link there too.
  return below(folderOfPath(target), lastPart(target));
}

async function leadsToFolder(path: DiskName): Promise<boolean> {
  const stats = await stat(onDisk(path), { throwIfNoEntry: false });
  return stats?.isDirectory() === true;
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
