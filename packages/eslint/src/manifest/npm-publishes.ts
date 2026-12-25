import { join, posix } from 'node:path';

import ignore from 'ignore';

import { isRecord, stringsAt } from '../unknown-values.ts';
import { readText } from '../workspace/root-files.ts';

type Matches = (path: string) => boolean;

/**
 * One line of an ignore file, for paths relative to the folder of that file.
 * A match leaves a path out, or, for a negated (`!`) rule, puts it back in.
 */
interface Rule {
  readonly negated: boolean;
  readonly file: Matches;
  readonly folder: Matches;
  /** Matches the folder, and each folder above a path that a negated rule names. */
  readonly way: Matches;
}

/** The rules that npm applies to the paths below one folder of the package. */
interface Level {
  /** Relative to the package's root. */
  readonly folder: string;
  readonly rules: readonly Rule[];
  /**
   * Whether npm publishes the folder itself, and does not only pass through it
   * to a path that a negated rule names. Only then can a rule of this level put
   * back what a level above leaves out.
   */
  readonly published: boolean;
}

/** Braces and extended globs: npm's matcher reads them, and the `ignore` package, as git, does not. */
const EXTENDED_GLOB = /[{}]|[!*+?@]\(/;

/** Matches the paths that one of `patterns` names, but not a path below one that it names. */
function matcher(patterns: readonly string[]): Matches {
  if (patterns.some((pattern) => EXTENDED_GLOB.test(pattern))) {
    const globs = patterns
      .map((pattern) =>
        pattern.startsWith('/') ? pattern.slice(1) : `**/${pattern}`,
      )
      .map((glob) => glob.toLowerCase());
    // npm's matcher ignores case, and its wildcards match a name that starts
    // with a dot; Node's reads the case on Linux, and skips such a name.
    return (path) => {
      const lower = path.toLowerCase();
      const undotted = lower.replaceAll(/(?<=^|\/)\./g, '_');
      return globs.some(
        (glob) =>
          posix.matchesGlob(lower, glob) || posix.matchesGlob(undotted, glob),
      );
    };
  }
  // As git, `ignore` leaves out all below a folder that a pattern names; npm
  // does not. The last rule puts each folder back, so only the path counts.
  const rules = ignore().add([...patterns, '!*/']);
  return (path) => rules.ignores(path);
}

/** The folders from the first one in `path` down: `src` and `src/a` for `src/a/b.ts`. */
function foldersAbove(path: string): string[] {
  const names = path.split('/').slice(0, -1);
  return names.map((_, index) => names.slice(0, index + 1).join('/'));
}

/** The folders above the path that `pattern` names, which starts with a slash. */
function foldersOnTheWay(pattern: string): string[] {
  // A slash inside braces splits no path, so any folder can be on the way.
  if (/\{[^}]*\//.test(pattern)) return ['/**'];
  return foldersAbove(pattern.slice(1)).map((folder) => `/${folder}`);
}

function parsedRule(line: string): Rule {
  const negated = line.startsWith('!');
  const text = negated ? line.slice(1) : line;
  const path = text.replace(/\/$/, '');
  // A pattern without an inner slash names a path at any depth.
  const pattern =
    path.includes('/') && !path.startsWith('/') ? `/${path}` : path;
  // npm takes `dist/**` for the folder `dist` too.
  const folderPatterns = pattern.endsWith('/**')
    ? [pattern, pattern.slice(0, -'/**'.length)]
    : [pattern];
  const matchesFolder = matcher(folderPatterns);
  return {
    negated,
    file: text.endsWith('/') ? () => false : matcher([pattern]),
    folder: matchesFolder,
    way:
      negated && pattern.startsWith('/')
        ? matcher([...folderPatterns, ...foldersOnTheWay(pattern)])
        : matchesFolder,
  };
}

/** What npm leaves out below each folder, unless a later rule names it: `defaults` of npm-packlist 11.3.2. */
const LEFT_OUT = [
  '.npmignore',
  '.gitignore',
  '**/.git',
  '**/.svn',
  '**/.hg',
  '**/CVS',
  '**/.git/**',
  '**/.svn/**',
  '**/.hg/**',
  '**/CVS/**',
  '/.lock-wscript',
  '/.wafpickle-*',
  '/build/config.gypi',
  'npm-debug.log',
  '**/.npmrc',
  '.*.swp',
  '.DS_Store',
  '**/.DS_Store/**',
  '._*',
  '**/._*/**',
  '*.orig',
  '/archived-packages/**',
].map(parsedRule);

/** What npm puts in and leaves out at the package's root, whatever the package says: `strict` of npm-packlist 11.3.2. */
const DECIDED_BY_NPM = [
  '!/package.json',
  '!/readme',
  '!/readme.*[^~$]',
  '!/copying',
  '!/copying.*[^~$]',
  '!/license',
  '!/license.*[^~$]',
  '!/licence',
  '!/licence.*[^~$]',
  '/.git',
  '/node_modules',
  '.npmrc',
  '/package-lock.json',
  '/npm-shrinkwrap.json',
  '/yarn.lock',
  '/pnpm-lock.yaml',
  '/bun.lockb',
  '/bun.lock',
  '/.npm-extension.mjs',
  '/.npm-extension.cjs',
].map(parsedRule);

/**
 * The rules that the `files` entries stand for: nothing is in, then each entry
 * in its order puts in, or with a `!` leaves out, what it names and all below
 * it. npm expands an entry against the disk first; the pattern itself gives
 * the same answer for a file that is not built yet.
 */
function filesRules(entries: readonly string[]): Rule[] {
  const lines = entries.flatMap((entry) => {
    const pattern = entry.replace(/^!+/, '').replace(/^\.?\//, '');
    if (pattern === '') return [];
    const path = posix.normalize(pattern).replace(/\/$/, '');
    const rule = `${entry.startsWith('!') ? '' : '!'}/${path}`;
    return [rule, `${rule}/**`];
  });
  return ['*', ...lines].map(parsedRule);
}

/** The paths of the commands that `bin` names, or else all in the folder that `directories.bin` names. */
function commandPaths(manifest: Record<string, unknown>): string[] {
  const { bin, directories } = manifest;
  const hasBin = Boolean(bin);
  if (
    !hasBin &&
    isRecord(directories) &&
    typeof directories['bin'] === 'string'
  )
    return [`${directories['bin']}/**`];
  return (isRecord(bin) ? Object.values(bin) : [bin]).filter(
    (path) => typeof path === 'string',
  );
}

/**
 * Puts in the files that `browser`, `main` and the commands name. npm resolves
 * the path of a command only: a `main` of `./index.js` puts nothing in there.
 */
function entryRules(manifest: Record<string, unknown>): Rule[] {
  const { browser, main } = manifest;
  const bins = commandPaths(manifest).map((path) => posix.join('/', path));
  return [browser, main]
    .filter((path) => typeof path === 'string')
    .map((path) => `/${path}`)
    .concat(bins)
    .map((path) => parsedRule(`!${path}`));
}

/** The rules of the ignore file that npm reads in `folder`: `.npmignore`, else `.gitignore`. */
function ignoreFileRules(folder: string): Rule[] {
  const text =
    readText(join(folder, '.npmignore')) ??
    readText(join(folder, '.gitignore')) ??
    '';
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map(parsedRule);
}

/** Whether `levels`, from the root down, leave `path` in: in each, the last rule that matches decides. */
function isLeftIn(
  levels: readonly Level[],
  path: string,
  as: 'file' | 'folder' | 'way',
): boolean {
  let leftIn = true;
  for (const { folder, rules, published } of levels) {
    if (!leftIn && !published) return false;
    const inside = posix.relative(folder, path);
    leftIn = rules.findLast((rule) => rule[as](inside))?.negated ?? leftIn;
  }
  return leftIn;
}

/**
 * Whether npm publishes the file at a path (relative to the package, with
 * `/`), for the package at `root` whose package.json is `manifest`. The file
 * need not exist: the answer comes from `files`, `main`, `browser` and `bin`,
 * and from the `.npmignore` or `.gitignore` of each folder above the file, so
 * it is the same before and after a build. An ignore file above the package
 * does not count, as in `npm publish <folder>`, which `nx release` runs.
 *
 * It follows npm-packlist 11.3.2, and `npm-publishes.test.ts` compares the two.
 * The function that it returns reads each ignore file once.
 */
export function npmPublishes(
  manifest: unknown,
  root: string,
): (path: string) => boolean {
  if (!isRecord(manifest) || manifest['private'] === true) return () => false;
  const { files } = manifest;
  const hasFiles = Boolean(files);
  // npm loops over a string too, so each character of it is an entry.
  const entries =
    typeof files === 'string'
      ? Array.from(files)
      : stringsAt(manifest, 'files');
  const top: Level = {
    folder: '',
    rules: [
      ...LEFT_OUT,
      // With a `files` field, npm reads no ignore file at the package's root.
      ...(hasFiles ? filesRules(entries) : ignoreFileRules(root)),
      ...DECIDED_BY_NPM,
      ...entryRules(manifest),
    ],
    published: true,
  };
  const rulesIn = new Map<string, readonly Rule[]>();
  return (path) => {
    if (path.startsWith('../')) return false;
    const levels = [top];
    for (const folder of foldersAbove(path)) {
      if (!isLeftIn(levels, folder, 'way')) return false;
      const rules = rulesIn.get(folder) ?? [
        ...LEFT_OUT,
        ...ignoreFileRules(join(root, folder)),
      ];
      rulesIn.set(folder, rules);
      levels.push({
        folder,
        rules,
        published: isLeftIn(levels, folder, 'folder'),
      });
    }
    return isLeftIn(levels, path, 'file');
  };
}
