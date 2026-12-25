import { existsSync } from 'node:fs';
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';

import { containsPath, isErrno, isMissingFileError } from '@zukhruf/fs';

import { Lockfile } from '../npm/lockfile.ts';

// What a snapshot gets its packages from, and where they go.
interface Source {
  // The real path of the repo, or of an install in the state folder.
  readonly root: string;
  readonly snapshot: string;
  // The packages that the snapshot gets as a copy, by their lockfile key.
  readonly copied: ReadonlySet<string>;
}

// Gives the snapshot a node_modules made from the install at `installRoot`
// (the repo, or an install in the state folder). Each node_modules folder is
// a real folder, so a tool that writes into node_modules (vite writes
// .vite-temp) writes into the snapshot. A workspace link, and each other link
// to a folder of the repo, points to the same path in the snapshot. Each other
// entry links to the installed entry, with an absolute path: a junction on
// Windows, which needs no administrator rights. Other dot entries, such as
// .vite and .cache, are tool state, and are left out.
//
// Node resolves the dependencies of a package from its real path. So a package
// that depends on a folder of the repo would read it beside the install: in
// the working tree, or in the commit that made the install. The snapshot gets
// a copy of each such package, whose real path is in the snapshot (#3434). A
// copy no longer finds a package that a generator wrote into a dot folder of
// the install, such as .prisma/client, so the snapshot then gets a copy of
// those too.
//
// A folder of `apart` gets its packages from a lockfile of its own.
export async function linkPackages(
  installRoot: string,
  snapshot: string,
  apart: ReadonlySet<string>,
): Promise<void> {
  const lockfile = await lockfileIn(snapshot);
  const source = {
    root: await realpath(installRoot),
    snapshot,
    copied: lockfile.linkDependents(),
  };
  // Each folder where npm can install a node_modules.
  for (const folder of lockfile.projects())
    if (folder === '' || !apart.has(join(snapshot, folder)))
      await mirror(source, folder);
}

// Deletes each node_modules folder that `linkPackages` made in the snapshot.
// The links in them go, not what they point to.
export async function unlinkPackages(snapshot: string): Promise<void> {
  for (const folder of (await lockfileIn(snapshot)).projects())
    await rm(join(snapshot, folder, 'node_modules'), {
      recursive: true,
      force: true,
    });
}

async function lockfileIn(snapshot: string): Promise<Lockfile> {
  return Lockfile.parse(
    await readFile(join(snapshot, 'package-lock.json'), 'utf8'),
  );
}

async function mirror(source: Source, folder: string): Promise<void> {
  const modules = join(source.root, folder, 'node_modules');
  if (!existsSync(modules)) return;
  // A link is read from where it really is: node_modules can be a link too.
  const installed = await realpath(modules);
  const destination = join(source.snapshot, folder, 'node_modules');
  await mkdir(destination, { recursive: true });
  const mirrorEntry = (name: string) =>
    link(
      source,
      posix.join(folder, 'node_modules', name),
      join(installed, name),
      join(destination, name),
    );
  for (const name of await readdir(installed)) {
    const entry = join(installed, name);
    if (name === '.bin') await copyBin(entry, join(destination, name));
    else if (name.startsWith('.')) {
      if (source.copied.size > 0)
        await copyGenerated(entry, join(destination, name));
    } else if (name.startsWith('@') && (await lstat(entry)).isDirectory()) {
      await mkdir(join(destination, name));
      for (const scoped of await readdir(entry))
        await mirrorEntry(`${name}/${scoped}`);
    } else await mirrorEntry(name);
  }
}

async function link(
  { root, snapshot, copied }: Source,
  key: string,
  entry: string,
  destination: string,
): Promise<void> {
  const stats = await lstat(entry);
  if (stats.isSymbolicLink()) {
    // A workspace link points into the repo, outside node_modules. It can
    // point to a folder that a build writes later, so it is read as text.
    const target = resolve(dirname(entry), await readlink(entry));
    const inTree = relative(root, target);
    if (containsPath(root, target)) {
      if (!inTree.split(sep).includes('node_modules'))
        return symlink(join(snapshot, inTree), destination, 'junction');
      // npm keeps each package in node_modules/.store, which the snapshot
      // does not have, so a copy of this link would point to nothing.
      if (copied.size > 0)
        throw new Error(
          `npm installed ${key} as a link to ${inTree} (install-strategy=linked); a package of this lockfile depends on a folder of the repo, and the snapshot can hold such a package only with install-strategy=hoisted or nested`,
        );
    }
  }
  if (copied.has(key)) return copyPackage(entry, destination);
  const isFolder = await stat(entry).then(
    (target) => target.isDirectory(),
    (error: unknown) => {
      if (isErrno(error, 'ENOENT')) return true;
      throw error;
    },
  );
  if (isFolder) return symlink(entry, destination, 'junction');
  return copyFile(entry, destination);
}

// A link in the package keeps its text, so it points into the snapshot.
async function copyPackage(source: string, destination: string): Promise<void> {
  await cp(source, destination, { recursive: true, verbatimSymlinks: true });
}

// Copies the packages of a dot entry of node_modules: the entry itself, or
// each folder in it, as in a scope folder. The `name` in its package.json
// tells a package from tool state: Prisma writes one for .prisma/client, and
// vite's .vite/deps/package.json has only a `type`.
async function copyGenerated(
  source: string,
  destination: string,
): Promise<void> {
  if (!(await lstat(source)).isDirectory()) return;
  if (await isPackage(source)) return copyPackage(source, destination);
  for (const name of await readdir(source))
    if (await isPackage(join(source, name)))
      await copyPackage(join(source, name), join(destination, name));
}

async function isPackage(folder: string): Promise<boolean> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'));
  } catch (error) {
    if (isMissingFileError(error) || error instanceof SyntaxError) return false;
    throw error;
  }
  return (
    typeof manifest === 'object' &&
    manifest !== null &&
    'name' in manifest &&
    typeof manifest.name === 'string'
  );
}

// A link in .bin keeps its relative text, so `../pkg/bin/x` resolves through
// the snapshot's node_modules, and a workspace bin runs from the snapshot. A
// file, such as a Windows .cmd shim, is copied.
async function copyBin(source: string, destination: string): Promise<void> {
  await mkdir(destination);
  for (const name of await readdir(source)) {
    const entry = join(source, name);
    if ((await lstat(entry)).isSymbolicLink())
      await symlink(await readlink(entry), join(destination, name));
    else await copyFile(entry, join(destination, name));
  }
}
