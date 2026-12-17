import { FileNotFoundError } from './file-not-found-error.ts';
import type { FileSystem } from './file-system.ts';

// path.Match and fs.Glob of Go 1.26 (src/path/match.go, src/io/fs/glob.go),
// on code points where Go steps by bytes (ADR 0017). match() is given one
// part of the pattern and one name of a folder, neither with a "/", so it
// has none of the checks of "/" that Go's path.Match makes on whole paths.

class BadPattern extends Error {}

interface Chunk {
  readonly star: boolean;
  readonly chunk: string;
  readonly rest: string;
}

function width(text: string, index: number): number {
  return (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
}

function scanChunk(pattern: string): Chunk {
  let start = 0;
  while (pattern[start] === '*') start++;
  const star = start > 0;
  let inRange = false;
  for (let i = start; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      if (i + 1 < pattern.length) i++;
    } else if (char === '[') inRange = true;
    else if (char === ']') inRange = false;
    else if (char === '*' && !inRange)
      return {
        star,
        chunk: pattern.slice(start, i),
        rest: pattern.slice(i),
      };
  }
  return { star, chunk: pattern.slice(start), rest: '' };
}

/** A character of a class, possibly escaped: getEsc of Go. */
function classCharacter(
  chunk: string,
  at: number,
): { readonly codePoint: number; readonly next: number } {
  let index = at;
  if (index >= chunk.length || chunk[index] === '-' || chunk[index] === ']')
    throw new BadPattern();
  if (chunk[index] === '\\') {
    index++;
    if (index >= chunk.length) throw new BadPattern();
  }
  const codePoint = chunk.codePointAt(index) ?? 0;
  const next = index + width(chunk, index);
  if (next >= chunk.length) throw new BadPattern();
  return { codePoint, next };
}

/**
 * The rest of `text` after `chunk` matched its start, or undefined. Reads the
 * whole chunk after a failure too, so a malformed chunk always throws.
 */
function matchChunk(chunk: string, text: string): string | undefined {
  let failed = false;
  let c = 0;
  let t = 0;
  while (c < chunk.length) {
    failed ||= t >= text.length;
    if (chunk[c] === '[') {
      const codePoint: number = failed ? -1 : (text.codePointAt(t) ?? -1);
      if (!failed) t += width(text, t);
      c++;
      const negated = chunk[c] === '^';
      if (negated) c++;
      let matched = false;
      for (let ranges = 0; !(chunk[c] === ']' && ranges > 0); ranges++) {
        const lo = classCharacter(chunk, c);
        let hi = lo;
        if (chunk[lo.next] === '-') hi = classCharacter(chunk, lo.next + 1);
        c = hi.next;
        matched ||= lo.codePoint <= codePoint && codePoint <= hi.codePoint;
      }
      c++;
      failed ||= matched === negated;
    } else if (chunk[c] === '?') {
      if (!failed) t += width(text, t);
      c++;
    } else {
      if (chunk[c] === '\\') {
        c++;
        if (c >= chunk.length) throw new BadPattern();
      }
      if (!failed) {
        failed = chunk.codePointAt(c) !== text.codePointAt(t);
        t += width(text, t);
      }
      c += width(chunk, c);
    }
  }
  return failed ? undefined : text.slice(t);
}

function matchStar(
  { star, chunk }: Chunk,
  text: string,
  last: boolean,
): string | undefined {
  const here = matchChunk(chunk, text);
  if (here !== undefined && (here.length === 0 || !last)) return here;
  if (!star) return undefined;
  for (let i = 0; i < text.length;) {
    i += width(text, i);
    const there = matchChunk(chunk, text.slice(i));
    if (there !== undefined && !(last && there.length > 0)) return there;
  }
  return undefined;
}

/** path.Match of Go on a name with no "/": throws BadPattern for a malformed pattern. */
function match(pattern: string, name: string): boolean {
  let rest = pattern;
  let text = name;
  while (rest.length > 0) {
    const chunk = scanChunk(rest);
    rest = chunk.rest;
    if (chunk.star && chunk.chunk === '') return true;
    const after = matchStar(chunk, text, rest.length === 0);
    if (after === undefined) {
      while (rest.length > 0) {
        const unread = scanChunk(rest);
        rest = unread.rest;
        matchChunk(unread.chunk, '');
      }
      return false;
    }
    text = after;
  }
  return text.length === 0;
}

function hasMeta(part: string): boolean {
  return /[*?[\\]/.test(part);
}

async function matchIn(
  fileSystem: FileSystem,
  folder: string,
  part: string,
): Promise<string[]> {
  try {
    const entries = await fileSystem.readDir(folder);
    return entries
      .filter((entry) => match(part, entry.name))
      .map((entry) =>
        folder === '.' ? entry.name : `${folder}/${entry.name}`,
      );
  } catch (error) {
    if (error instanceof FileNotFoundError) return [];
    throw error;
  }
}

/**
 * The names of the file system that match the pattern, as Go's `fs.Glob`:
 * the syntax of Go's `path.Match`, matched one folder at a time through
 * `readDir`, so `*` never crosses a `/`. The matches come folder by folder,
 * each folder's names in their sorted order. A folder that the file system
 * does not have gives no match; every other error rejects.
 */
export async function glob(
  fileSystem: FileSystem,
  pattern: string,
): Promise<string[]> {
  const parts = pattern.split('/');
  try {
    match(pattern, '');
    for (const part of parts) match(part, '');
  } catch (error) {
    if (!(error instanceof BadPattern)) throw error;
    throw Object.assign(
      new TypeError(
        `The pattern ${JSON.stringify(pattern)} is malformed for path.Match of Go: a class must be closed and not empty, and a "\\" must not end the pattern`,
      ),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
  }
  const literal = parts.slice(0, -1).findIndex(hasMeta);
  const start = literal === -1 ? parts.length - 1 : literal;
  let matches = [start === 0 ? '.' : parts.slice(0, start).join('/')];
  for (const part of parts.slice(start)) {
    const found = await Promise.all(
      matches.map((folder) => matchIn(fileSystem, folder, part)),
    );
    matches = found.flat();
  }
  return matches;
}
