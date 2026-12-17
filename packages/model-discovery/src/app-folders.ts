import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';

import type { Discoverer, Finding } from './finding.ts';
import { folderProblem } from './folder-problem.ts';
import { groupTree, readGlob, readTree } from './folder-tree.ts';

/** A glob relative to `home`; each match is a folder that one app keeps. */
type Row =
  /** The app is the row's own. */
  | { readonly pattern: string; readonly source: string }
  /** The app is the name of the match's parent folder, as `<app>` in `Application Support/<app>/models`. */
  | { readonly pattern: string; readonly sourceIsParent: true };

/**
 * Where apps keep their models, relative to a home folder: today's
 * `owners.ts` rows, the rows of agent-plugin #7593, and elt's
 * `Application Support/*` glob (`speech-models.ts:64`), which comes last so a
 * named row keeps its folder.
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
  { pattern: 'Library/Application Support/*/models', sourceIsParent: true },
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
        try {
          real = await realpath(folder);
        } catch (error) {
          const problem = folderProblem(error, this.name, folder);
          if (problem !== undefined) yield problem;
          continue;
        }
        // Real paths, so a row that spells a folder in another case on a
        // volume that ignores case still finds it claimed.
        if (claimed.some((each) => isWithin(each, real))) continue;
        claimed.push(real);
        const app = 'source' in row ? row.source : basename(dirname(folder));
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
