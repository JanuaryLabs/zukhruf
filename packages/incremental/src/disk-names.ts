import { isUtf8 } from 'node:buffer';
import type { Dirent, GlobOptions } from 'node:fs';
import { glob, readdir, readlink, realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';

import { DiskNameError } from './disk-name-error.ts';

// The one module that reads a name from the disk; a lint rule keeps it so. On
// Linux a name is bytes. Node gives U+FFFD for each one that is not UTF-8, and
// that string is the name of another file.

/** A name, a path or the text of a link, as the disk has it. */
export type DiskName =
  | { readonly kind: 'text'; readonly bytes: Buffer; readonly text: string }
  | { readonly kind: 'not-utf8'; readonly bytes: Buffer };

function diskName(bytes: Buffer): DiskName {
  return isUtf8(bytes)
    ? { kind: 'text', bytes, text: bytes.toString() }
    : { kind: 'not-utf8', bytes };
}

/** The text of a name that the lock or a reason must have. */
export function requireText(name: DiskName): string {
  if (name.kind === 'text') return name.text;
  throw new DiskNameError(name.bytes.toString());
}

/** The text of a symbolic link. */
export async function linkText(path: string): Promise<DiskName> {
  return diskName(await readlink(path, { encoding: 'buffer' }));
}

/** The path with each symbolic link resolved. */
export async function realPath(path: string): Promise<DiskName> {
  return diskName(await realpath(path, { encoding: 'buffer' }));
}

/** The folder that a path is in. */
export function folderOfPath({ bytes }: DiskName): DiskName {
  // Latin-1 has one character for each byte, so `dirname` loses none.
  const folder = dirname(bytes.toString('latin1'));
  return diskName(Buffer.from(folder, 'latin1'));
}

/** The names of the entries of a folder. */
export async function namesIn(folder: string): Promise<DiskName[]> {
  return (await readdir(folder, { encoding: 'buffer' })).map(diskName);
}

// An entry that Node listed, by its path.
function pathOnDisk({ parentPath, name }: Dirent<Buffer>): DiskName {
  return diskName(
    Buffer.concat([
      // Typed as a string, and a Buffer in a folder below the one listed.
      Buffer.from(parentPath),
      Buffer.from(sep),
      name,
    ]),
  );
}

/** The entries of a folder, each with its path and what it is. */
export async function entriesIn(
  folder: string,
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
