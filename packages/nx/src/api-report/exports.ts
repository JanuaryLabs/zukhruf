/**
 * The entries of a package's `exports` that name a declaration file in their
 * top-level `types` condition: the entry points that API Extractor reads
 * (ADR 0034). A subpath may hold one `*`, as Node's subpath patterns do. A
 * shorthand `exports` that is only conditions is the entry `.`.
 */
export interface TypesEntry {
  subpath: string;
  /** Relative to the package root, with no leading `./`. */
  types: string;
}

export interface Manifest {
  name?: unknown;
  private?: unknown;
  exports?: unknown;
}

export function typesEntries(manifest: Manifest): TypesEntry[] {
  if (manifest.private === true || typeof manifest.name !== 'string') {
    return [];
  }
  const { exports } = manifest;
  if (typeof exports !== 'object' || exports === null) {
    return [];
  }
  const map: [string, unknown][] = Object.entries(exports);
  const subpaths: [string, unknown][] = map.every(([key]) =>
    key.startsWith('.'),
  )
    ? map
    : [['.', exports]];
  return subpaths.flatMap(([subpath, target]) =>
    typeof target === 'object' &&
    target !== null &&
    'types' in target &&
    typeof target.types === 'string' &&
    /\.d\.[cm]?ts$/.test(target.types)
      ? [{ subpath, types: target.types.replace(/^\.\//, '') }]
      : [],
  );
}

/**
 * The report file of an entry: the unscoped package name, then the subpath
 * without its `./` and with each `/` as `-`, so `@zukhruf/mutex` gives
 * `mutex.api.md` for `.` and `mutex.sqlserver.api.md` for `./sqlserver`.
 * API Extractor adds `.api.md` to this base.
 */
export function reportName(packageName: string, subpath: string) {
  const unscoped = packageName.replace(/^@[^/]+\//, '');
  return subpath === '.'
    ? unscoped
    : `${unscoped}.${subpath.slice(2).replaceAll('/', '-')}`;
}
