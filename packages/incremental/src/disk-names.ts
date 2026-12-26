import { isUtf8 } from 'node:buffer';
import { type Dirent, type GlobOptions, realpathSync } from 'node:fs';
import { glob, readdir, readlink, realpath } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute as isAbsoluteText,
  join,
  resolve,
  sep,
} from 'node:path';

import { containsPath, isErrno } from '@zukhruf/fs';

import { DiskNameError } from './disk-name-error.ts';

// The one module that reads a name from the disk; a lint rule keeps it so. On
// Linux a name is bytes. Node gives U+FFFD for each one that is not UTF-8, and
// that string is the name of another file. So a path is followed as bytes, and
// what the lock records, a prune deletes or an event names is text.

/** A name, a path or the text of a link, as the disk has it. */
export type DiskName =
  | { readonly kind: 'text'; readonly bytes: Buffer; readonly text: string }
  | { readonly kind: 'not-utf8'; readonly bytes: Buffer };

function diskName(bytes: Buffer): DiskName {
  return isUtf8(bytes)
    ? { kind: 'text', bytes, text: bytes.toString() }
    : { kind: 'not-utf8', bytes };
}

/** The name of a string: its bytes are those that Node gives the disk. */
export function named(text: string): DiskName {
  return { kind: 'text', bytes: Buffer.from(text), text };
}

/** The text of a name that the lock or a reason must have. */
export function requireText(name: DiskName): string {
  if (name.kind === 'text') return name.text;
  throw new DiskNameError(name.bytes.toString());
}

/** The path as a function of node:fs takes it to find this file and no other. */
export function onDisk(path: DiskName): string | Buffer {
  return path.kind === 'text' ? path.text : path.bytes;
}

/**
 * One string for each name: for the key of a Map, and never for the disk. It is
 * Latin-1, which has one character for each byte.
 */
export function keyOf({ bytes }: DiskName): string {
  return bytes.toString('latin1');
}

// node:path takes no Buffer. Its separators are ASCII, so it loses no byte.
function byBytes(path: DiskName, part: (latin1: string) => string): DiskName {
  return diskName(Buffer.from(part(keyOf(path)), 'latin1'));
}

/** The folder that a path is in. */
export function folderOfPath(path: DiskName): DiskName {
  return byBytes(path, dirname);
}

/** The last part of a path. */
export function lastPart(path: DiskName): DiskName {
  return byBytes(path, basename);
}

export function isAbsolute(path: DiskName): boolean {
  return isAbsoluteText(keyOf(path));
}

/** Never normalized: `..` after a linked folder is the parent of its target. */
export function below(folder: DiskName, path: DiskName): DiskName {
  return diskName(Buffer.concat([folder.bytes, Buffer.from(sep), path.bytes]));
}

/** The text of a symbolic link. */
export async function linkText(path: string | Buffer): Promise<DiskName> {
  return diskName(await readlink(path, { encoding: 'buffer' }));
}

/** The path with each symbolic link resolved. */
export async function realPath(path: string): Promise<DiskName> {
  return diskName(await realpath(path, { encoding: 'buffer' }));
}

/**
 * The absolute path of a folder that a host names. `resolve` starts a relative
 * path with the string of the working folder, which leads to another folder
 * when a name on the disk is not UTF-8. So each path at or under the outermost
 * folder with such a name is refused: one that a host resolved itself, and one
 * that really names the other folder, have the same string.
 */
export function absolutePath(path: string): string {
  const absolute = resolve(path);
  if (!absolute.includes('\ufffd') || !inDecodedFolder(absolute))
    return absolute;
  // Only `native` finds such a folder: the other form looks for the string.
  const working = diskName(realpathSync.native('.', { encoding: 'buffer' }));
  // Node keeps the string of the working folder when a folder on it is renamed.
  // The path was resolved from that string, so it leads to another folder.
  if (working.bytes.toString() !== process.cwd())
    throw new DiskNameError(process.cwd());
  const raw = outermostRaw(working);
  if (raw !== undefined && containsPath(raw, absolute))
    throw new DiskNameError(raw);
  return absolute;
}

// Whether the path is at or under the first folder on the working path with
// U+FFFD in its name. The bytes on the disk say if that character is real.
function inDecodedFolder(absolute: string): boolean {
  let working: string;
  try {
    working = process.cwd();
  } catch (error) {
    // The working folder was deleted, so no path was resolved from it.
    if (isErrno(error, 'ENOENT')) return false;
    throw error;
  }
  const parts = working.split(sep);
  const first = parts.findIndex((part) => part.includes('\ufffd'));
  if (first === -1) return false;
  return containsPath(parts.slice(0, first + 1).join(sep), absolute);
}

// The first folder on a path whose name is not UTF-8, as a string.
function outermostRaw(path: DiskName): string | undefined {
  let raw: string | undefined;
  let folder = path;
  while (folder.kind === 'not-utf8') {
    raw = folder.bytes.toString();
    folder = folderOfPath(folder);
  }
  return raw;
}

/** The names of the entries of a folder. */
export async function namesIn(folder: string): Promise<DiskName[]> {
  return (await readdir(folder, { encoding: 'buffer' })).map(diskName);
}

// An entry that Node listed, by its path.
function pathOnDisk({ parentPath, name }: Dirent<Buffer>): DiskName {
  return diskName(
    Buffer.concat([
      // Typed as a string, and a Buffer in a folder below the one listed, or
      // when the folder was given as one.
      Buffer.from(parentPath),
      Buffer.from(sep),
      name,
    ]),
  );
}

/** The entries of a folder, each with its path and what it is. */
export async function entriesIn(
  folder: string | Buffer,
): Promise<{ readonly path: DiskName; readonly entry: Dirent<Buffer> }[]> {
  const entries = await readdir(folder, {
    withFileTypes: true,
    encoding: 'buffer',
  });
  return entries.map((entry) => ({ path: pathOnDisk(entry), entry }));
}

/** The path of each file under a folder, at any depth. */
export async function filesUnder(folder: string): Promise<DiskName[]> {
  const entries = await readdir(folder, {
    recursive: true,
    withFileTypes: true,
    encoding: 'buffer',
  });
  return entries.filter((entry) => entry.isFile()).map(pathOnDisk);
}

/**
 * The path of each file that a glob matches. Node's glob enters no folder whose
 * name is not UTF-8, so a file in one is not here.
 */
export async function* filesMatching(
  pattern: string,
  options: Pick<GlobOptions, 'cwd' | 'exclude'>,
): AsyncGenerator<DiskName> {
  for await (const match of glob(pattern, {
    ...options,
    withFileTypes: true,
  })) {
    if (!match.isFile()) continue;
    // `glob` has no `encoding`. A name with U+FFFD can be real, or stand for
    // bytes that are not UTF-8: the folder says which.
    if (!match.name.includes('\ufffd')) {
      yield diskName(Buffer.from(join(match.parentPath, match.name)));
      continue;
    }
    for (const { path, entry } of await entriesIn(match.parentPath))
      if (entry.isFile() && entry.name.toString() === match.name) yield path;
  }
}
