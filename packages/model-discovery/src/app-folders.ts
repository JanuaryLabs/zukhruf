import { readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';

import type { Discoverer, Finding } from './finding.ts';
import {
  folderProblem,
  folderRefusal,
  refusalProblem,
} from './folder-problem.ts';
import { groupTree, isCandidate, readGlob, readTree } from './folder-tree.ts';

/**
 * A glob relative to `home`; each match is a folder that one app keeps, or a
 * model file that the folder holding it keeps.
 */
type Row =
  /** The app is the row's own. */
  | { readonly pattern: string; readonly source: string }
  /**
   * The app is the name of a folder of the match: its parent, as `<app>` in
   * `Application Support/<app>/models`, or the match itself, as `<app>` in
   * `Models/<app>`. A match that is a file is a model of the folder that holds
   * it: a model file directly in `~/Models` is a model of `Models`.
   */
  | { readonly pattern: string; readonly sourceFrom: 'parent' | 'match' };

/**
 * Where apps keep their models, relative to a home folder: today's
 * `owners.ts` rows, the rows of agent-plugin #7593, elt's
 * `Application Support/*` glob (`speech-models.ts:64`) and its `Models/**`
 * (`speech-models.ts:65`), which come last so a named row keeps its folder.
 */
const rows: readonly Row[] = [
  { pattern: '.omlx', source: 'oMLX' },
  { pattern: 'Library/Application Support/hex', source: 'Hex' },
  { pattern: 'models/handy', source: 'Handy' },
  {
    pattern: 'Library/Application Support/com.pais.handy/models',
    source: 'Handy',
  },
  { pattern: '.cache/huggingface/transformers-js', source: 'transformers.js' },
  { pattern: '.cache/memory-curator', source: 'memory-curator' },
  { pattern: 'Library/Application Support/Dia', source: 'Dia' },
  { pattern: 'Library/Application Support/Google', source: 'Google Chrome' },
  { pattern: '.agent-browser/profiles/*', source: 'agent-browser' },
  { pattern: 'Library/Group Containers/group.com.apple.*', source: 'macOS' },
  { pattern: 'Library/Trial', source: 'macOS' },
  { pattern: 'Library/Caches/com.apple.*', source: 'macOS' },
  { pattern: 'Library/Application Support/Codex', source: 'Codex' },
  { pattern: 'Library/Application Support/*/models', sourceFrom: 'parent' },
  { pattern: 'Models/*', sourceFrom: 'match' },
];

/**
 * The models that apps keep: each folder of the table under `home`, and each
 * `<App>.app` bundle in `applications`, read at any depth in this process and
 * grouped as model folders and single files. Each is an owner claim of its
 * app. A folder that is not there is skipped.
 */
export class AppFolders implements Discoverer {
  readonly name = 'app-folders';
  readonly #home: string;
  readonly #applications: readonly string[];

  constructor(input: {
    readonly home: string;
    /** Folders that hold `<App>.app` bundles, such as `/Applications`; a model inside a bundle is an owner claim of that app. */
    readonly applications: readonly string[];
  }) {
    this.#home = input.home;
    this.#applications = input.applications;
  }

  async *discover(signal: AbortSignal): AsyncGenerator<Finding> {
    signal.throwIfAborted();
    const claimed: string[] = [];
    for (const row of rows) {
      const glob = await readGlob(this.#home, row.pattern, this.name, signal);
      yield* glob.problems;
      for (const folder of glob.matches) {
        let real;
        let isFile;
        try {
          real = await realpath(folder);
          isFile = (await stat(real)).isFile();
        } catch (error) {
          const problem = folderProblem(error, this.name, folder);
          if (problem !== undefined) yield problem;
          continue;
        }
        // Real paths, so a row that spells a folder in another case on a
        // volume that ignores case still finds it claimed.
        if (claimed.some((each) => isWithin(each, real))) continue;
        claimed.push(real);
        if (isFile) {
          yield* this.#file(
            folder,
            'source' in row ? row.source : basename(dirname(folder)),
          );
          continue;
        }
        const app =
          'source' in row
            ? row.source
            : basename(row.sourceFrom === 'parent' ? dirname(folder) : folder);
        yield* this.#folder(folder, app, signal);
      }
    }
    for (const applications of this.#applications) {
      let bundles: string[];
      try {
        bundles = (await readdir(applications, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
          .map((entry) => entry.name)
          .toSorted();
      } catch (error) {
        const problem = folderProblem(error, this.name, applications);
        if (problem !== undefined) yield problem;
        continue;
      }
      for (const bundle of bundles) {
        yield* this.#folder(
          join(applications, bundle),
          basename(bundle, '.app'),
          signal,
        );
      }
    }
  }

  /** A match that is a file: a model of its own when it is a candidate of a folder read. */
  async *#file(path: string, source: string): AsyncGenerator<Finding> {
    let candidate;
    try {
      candidate = await isCandidate(path, basename(path));
    } catch (error) {
      const refusal = folderRefusal(error);
      if (refusal !== 'absent')
        yield refusalProblem(refusal, this.name, path, 'file');
      return;
    }
    if (!candidate) return;
    const tree = {
      candidates: [path],
      configured: new Set<string>(),
      onlyFolders: new Set<string>(),
      problems: [],
    };
    for (const { id, parts } of groupTree(tree))
      yield { kind: 'stored', source, id, claim: 'owner', parts };
  }

  async *#folder(
    folder: string,
    source: string,
    signal: AbortSignal,
  ): AsyncGenerator<Finding> {
    const tree = await readTree(folder, this.name, signal);
    yield* tree.problems;
    for (const { id, parts } of groupTree(tree))
      yield { kind: 'stored', source, id, claim: 'owner', parts };
  }
}

/** Whether `path` is `folder` or lies below it. */
function isWithin(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return inside === '' || !(inside === '..' || inside.startsWith(`..${sep}`));
}
