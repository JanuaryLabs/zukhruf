import { execFileSync } from 'node:child_process';
import { basename, dirname } from 'node:path';

import type { MarkdownRuleDefinition } from '@eslint/markdown';

/** The extensions of a source file that a doc cites by line. */
const SOURCE_EXTENSIONS = [
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'yml',
  'yaml',
  'py',
  'go',
  'rs',
  'sh',
  'sql',
  'css',
  'html',
];

/**
 * `<path>.<ext>:<line>`, with an optional `-<line>` or `:<column>` after it.
 * The path does not continue a longer word, path or package name.
 */
const CITATION = new RegExp(
  String.raw`(?<![\w./@-])((?:[\w@.-]+\/)*[\w@.-]+\.(?:${SOURCE_EXTENSIONS.join('|')})):(\d+)(?:[-–:]\d+)?`,
  'g',
);

/** The files that `git ls-files` lists for one repo. */
class TrackedFiles {
  readonly #paths: readonly string[];
  readonly #byName = new Map<string, number>();

  constructor(paths: readonly string[]) {
    this.#paths = paths;
    for (const path of paths) {
      const name = basename(path);
      this.#byName.set(name, (this.#byName.get(name) ?? 0) + 1);
    }
  }

  /**
   * Whether `path` names a file of this repo: a path with a `/` when a tracked
   * file equals it or ends with it, a bare file name when exactly one tracked
   * file has that name (a name that several files share may be another
   * tool's).
   */
  has(path: string): boolean {
    if (!path.includes('/')) return this.#byName.get(path) === 1;
    const suffix = `/${path}`;
    return this.#paths.some((file) => file === path || file.endsWith(suffix));
  }
}

/** The process exits 128 when git runs outside a repo. */
function isOutsideRepo(error: unknown): boolean {
  return Error.isError(error) && 'status' in error && error.status === 128;
}

const rootByFolder = new Map<string, string | null>();
const trackedByRoot = new Map<string, TrackedFiles>();

/** The tracked files of the repo that holds `folder`; undefined outside a repo. */
function trackedFiles(folder: string): TrackedFiles | undefined {
  let root = rootByFolder.get(folder);
  if (root === undefined) {
    try {
      root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: folder,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch (error) {
      if (!isOutsideRepo(error)) throw error;
      root = null;
    }
    rootByFolder.set(folder, root);
  }
  if (root === null) return undefined;
  let tracked = trackedByRoot.get(root);
  if (tracked === undefined) {
    const listing = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 1024,
    });
    tracked = new TrackedFiles(listing.split('\0').filter(Boolean));
    trackedByRoot.set(root, tracked);
  }
  return tracked;
}

/**
 * A doc that cites a file of its own repo by line drifts on every edit of
 * that file. A path that no tracked file has, such as a file of another
 * project or a version of an upstream file, is not reported.
 */
const rule: MarkdownRuleDefinition<{
  RuleOptions: [];
  MessageIds: 'lineCitation';
}> = {
  meta: {
    type: 'problem',
    languages: ['markdown/commonmark', 'markdown/gfm'],
    docs: {
      description:
        'Disallow a citation of a file of the repo by line, which drifts on every edit',
    },
    schema: [],
    messages: {
      lineCitation:
        'Cite {{path}} by its symbol (function, class or type) and file, not by line {{line}}: a line number drifts on every edit.',
    },
  },
  create(context) {
    const tracked = trackedFiles(dirname(context.physicalFilename));
    if (tracked === undefined) return {};
    const { sourceCode } = context;

    const check = (
      node: NonNullable<Parameters<typeof sourceCode.getText>[0]>,
    ): void => {
      const [start] = sourceCode.getRange(node);
      const text = sourceCode.getText(node);
      for (const match of text.matchAll(CITATION)) {
        const [token, path = '', line = ''] = match;
        if (!tracked.has(path.replace(/^\.\//, ''))) continue;
        const from = start + match.index;
        context.report({
          loc: {
            start: sourceCode.getLocFromIndex(from),
            end: sourceCode.getLocFromIndex(from + token.length),
          },
          messageId: 'lineCitation',
          data: { path, line },
        });
      }
    };

    return { text: check, inlineCode: check };
  },
};

export default rule;
