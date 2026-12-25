import { readFileSync, statSync } from 'node:fs';

import * as ts from 'typescript';

interface Entry<T> {
  readonly stamp: string;
  readonly value: T;
}

/**
 * A copy of the stamp of `FileStamp` of `@zukhruf/fs`, which this source cannot
 * import: the root config runs it before any `dist` exists (ADR 0003). The
 * kernel sets the change time, so an edit that gives back the write time is
 * seen too.
 */
function fileStamp(file: string): string {
  const stats = statSync(file, { bigint: true });
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

/**
 * A function that gives what `derive` makes of the TypeScript source of a file,
 * and parses the file again only when its stamp changed, so a long-lived ESLint
 * process (an editor) sees an edit. The nodes have no `parent`. An error of the
 * stat, the read or `derive` reaches the caller and is not kept.
 */
export function parsedFile<T>(
  derive: (source: ts.SourceFile) => T,
): (file: string) => T {
  const entries = new Map<string, Entry<T>>();
  return (file) => {
    // The stamp comes before the read: a write between the two leaves an old
    // stamp, and the next call reads again.
    const stamp = fileStamp(file);
    const entry = entries.get(file);
    if (entry?.stamp === stamp) return entry.value;
    // The TypeScript parser alone: an ESLint parse (ESTree, tokens, scopes)
    // costs nine times as much.
    const value = derive(
      ts.createSourceFile(
        file,
        readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        false,
        ts.ScriptKind.TS,
      ),
    );
    entries.set(file, { stamp, value });
    return value;
  };
}
