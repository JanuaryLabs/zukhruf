import { Minimatch } from 'minimatch';

/** What a pattern gives among the paths of a dataset. */
export type PatternMatches =
  | { readonly kind: 'matched'; readonly files: readonly string[] }
  | { readonly kind: 'unsupported' };

/** `FILES_TO_IGNORE` of datasets 5.2.0 (`data_files.py:109-116`). */
const IGNORED_NAMES = new Set([
  'README.md',
  'config.json',
  'dataset_info.json',
  'dataset_infos.json',
  'dummy_data.zip',
  'dataset_dict.json',
]);

/** A class as fsspec closes it: at the first `]` that is not its first member. A `[` with no such `]` is text. */
const CLASS = /\[(?!!?\][^\]]*$)(!?\]?[^\]]*)\]/g;

/**
 * The files that a pattern gives, in the order of their UTF-8 bytes, as
 * `resolve_pattern` of datasets gives them (`data_files.py:303-406`), or
 * `unsupported` when minimatch reads the pattern in another way than fsspec
 * (ADR 0004). The pattern and the paths are relative to the root of the
 * dataset, with no empty, `.` or `..` part.
 */
export function matchPattern(
  pattern: string,
  paths: readonly string[],
): PatternMatches {
  const matches = patternMatcher(pattern);
  if (matches === undefined) return { kind: 'unsupported' };
  return {
    kind: 'matched',
    files: paths
      .filter((path) => matches(path) && !isSkipped(path, pattern))
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
  };
}

/** The pattern from the root of the dataset. The skip rules of datasets count the parts of the data_dir too. */
export function belowDataDir(
  dataDir: string | undefined,
  pattern: string,
): string {
  return dataDir === undefined ? pattern : `${dataDir}/${pattern}`;
}

/** The answer of fsspec for each path, before datasets skips any. undefined: minimatch can give another one. */
export function patternMatcher(
  pattern: string,
): ((path: string) => boolean) | undefined {
  if (!/[*?[]/.test(pattern)) return (path) => path === pattern;
  if (isReadDifferently(pattern)) return undefined;
  const glob = new Minimatch(pattern, {
    nobrace: true,
    noext: true,
    dot: true,
    nonegate: true,
    nocomment: true,
  });
  return (path) => glob.match(path);
}

/**
 * Whether a text has a feature that minimatch reads in another way than fsspec.
 * No feature holds a slash, so a pattern below a data_dir has one exactly when
 * the data_dir or the pattern has one.
 */
export function isReadDifferently(text: string): boolean {
  return (
    text.includes('\\') ||
    // fsspec splits the pattern at each slash first, so no class holds one.
    text
      .split('/')
      .some(
        (part) =>
          (part !== '**' && part.includes('**')) ||
          part
            .matchAll(CLASS)
            .some(([, members = '']) => /^[!^]|\[:[a-z]+:$/.test(members)),
      )
  );
}

/** The files that datasets passes over although the pattern matches them (`data_files.py:164-256`, `:359`). */
function isSkipped(path: string, pattern: string): boolean {
  const file = path.split('/');
  const asked = pattern.split('/');
  const name = file.at(-1) ?? path;
  return (
    (IGNORED_NAMES.has(name) && name !== asked.at(-1)) ||
    file.filter(isHidden).length !== asked.filter(isHidden).length ||
    specialFolders(file) !== specialFolders(asked)
  );
}

function isHidden(part: string): boolean {
  return part.startsWith('.') && /[^.]/.test(part);
}

function specialFolders(parts: readonly string[]): number {
  return parts.slice(0, -1).filter((part) => part.startsWith('__')).length;
}
