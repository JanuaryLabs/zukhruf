import { posix } from 'node:path';

import { FileNotFoundError } from './file-not-found-error.ts';
import type { DirEntry, FileSystem } from './file-system.ts';

// A part with one of these characters can mean more than its own text to
// minimatch, the matcher of Node's path.matchesGlob; a part without them is
// the name of a folder.
const magic = /[*?[\]{}()!+@\\]/;

async function list(
  fileSystem: FileSystem,
  folder: string,
): Promise<readonly DirEntry[]> {
  try {
    return await fileSystem.readDir(folder);
  } catch (error) {
    if (error instanceof FileNotFoundError) return [];
    throw error;
  }
}

interface Pattern {
  readonly parts: readonly string[];
  /** Whether the parts are not the names of the folders one by one. */
  readonly entangled: boolean;
}

// A brace that minimatch closes where it ends here, and that holds no `/`.
const plainBrace = /\{[^{}/,]*,[^{}/]*\}/g;

function parse(pattern: string): Pattern {
  const parts = pattern.split('/');
  return {
    parts,
    entangled:
      // matchesGlob reads a `\` as a `/`.
      pattern.includes('\\') ||
      // An alternative can hold a `/`. Node exports no brace expansion.
      /\{[^/]*\/[^}]*\}/.test(pattern.replaceAll(plainBrace, '')) ||
      // matchesGlob drops an empty part and a `.`, and a `..` together with
      // the part before it.
      parts.some(
        (part) => ['', '.'].includes(part) || posix.matchesGlob('..', part),
      ),
  };
}

/**
 * The parts, by index, that can match an entry of `name`, when the parts `at`
 * can match `name` itself; the index after the last part says that the pattern
 * can end at `name`. As in fs.glob of Node, a `**` does not go into a folder
 * that starts with `.`: the part after it has to match the name.
 */
function below(
  name: string,
  { parts, entangled }: Pattern,
  at: ReadonlySet<number>,
): Set<number> {
  const found = new Set<number>();
  const open = new Set(at);
  for (const index of open) {
    const part = parts[index];
    if (part === undefined) continue;
    const deep = part === '**' || part.includes('{');
    if (deep && entangled) found.add(index).add(parts.length);
    if (deep && !name.startsWith('.')) found.add(index);
    // It can stand for no folder at all, also a brace such as `{a,**}`.
    if (deep) open.add(index + 1);
    if (posix.matchesGlob(name, part)) found.add(index + 1);
  }
  return found;
}

/** The paths under `folder`, down to where no part of the pattern can match. */
async function walk(
  fileSystem: FileSystem,
  folder: string,
  pattern: Pattern,
  at: ReadonlySet<number>,
): Promise<string[]> {
  const entries = await list(fileSystem, folder);
  const found = await Promise.all(
    entries.map(async ({ name, isDirectory }) => {
      const path = folder === '.' ? name : `${folder}/${name}`;
      const next = below(name, pattern, at);
      const own = next.delete(pattern.parts.length) ? [path] : [];
      return isDirectory && next.size > 0
        ? [...own, ...(await walk(fileSystem, path, pattern, next))]
        : own;
    }),
  );
  return found.flat();
}

/**
 * The paths of the file system that `path.posix.matchesGlob` of Node matches
 * with the pattern: `*` and `?` stay in one folder, `**` crosses folders,
 * `[!a]` and `{a,b}` as minimatch reads them, and a name that starts with `.`
 * matches only a pattern that starts with `.` there. It lists through
 * `readDir` only the folders that the pattern can reach, and follows no
 * symbolic link: `**` goes into a folder that starts with `.` only when the
 * part after it matches the name, but into each when the pattern has a brace
 * with a `/`, a `\` or an empty, `.` or `..` part. The paths come depth first:
 * each folder's entries in the byte order of their names, a folder before what
 * it holds. A folder that the file system does not have gives no path; every
 * other error rejects.
 */
export async function glob(
  fileSystem: FileSystem,
  pattern: string,
): Promise<string[]> {
  // Throws the TypeError of a pattern too long for minimatch, before any read.
  posix.matchesGlob('', pattern);
  const parsed = parse(pattern);
  const { parts } = parsed;
  const literal = parts.slice(0, -1).findIndex((part) => magic.test(part));
  const start = literal === -1 ? parts.length - 1 : literal;
  const root = start === 0 ? '.' : parts.slice(0, start).join('/');
  const paths = await walk(fileSystem, root, parsed, new Set([start]));
  return paths.filter((path) => posix.matchesGlob(path, pattern));
}
