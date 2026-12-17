import { readFile, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import type { Discoverer, Finding } from './finding.ts';
import { folderProblem } from './folder-problem.ts';
import { repoId } from './folder-tree.ts';
import { quantizations } from './quantizations.ts';

/** Git's short form of a commit, as the id of a revision that no ref names. */
const shortCommit = 7;

const source = 'Hugging Face';

/**
 * The models of the Hugging Face hub cache: one `Stored` for each revision
 * and GGUF quantization of each `models--<org>--<repo>/` folder (ADR 0006).
 *
 * The scan mirrors `scan_cache_dir` of Python `huggingface_hub`: `refs/` is
 * read when it is there, and each `snapshots/<commit>/` is read at any depth.
 * `scanCacheDir` of `@huggingface/hub` drops a repo with no `refs/`; when
 * huggingface.js PR #2989 ships, this scan becomes `scanCacheDir` (zukhruf
 * #8807).
 */
export class HuggingFaceCache implements Discoverer {
  readonly name = 'hugging-face-cache';
  readonly #cacheDir: string;

  constructor(input: { readonly cacheDir: string }) {
    this.#cacheDir = input.cacheDir;
  }

  async *discover(signal: AbortSignal): AsyncGenerator<Finding> {
    signal.throwIfAborted();
    let repos;
    try {
      repos = await readdir(this.#cacheDir, { withFileTypes: true });
    } catch (error) {
      const problem = folderProblem(error, this.name, this.#cacheDir);
      if (problem !== undefined) yield problem;
      return;
    }
    const names = repos
      .filter(
        // A repo folder that links elsewhere is read, as `scan_cache_dir` does.
        (entry) =>
          (entry.isDirectory() || entry.isSymbolicLink()) &&
          entry.name.startsWith('models--'),
      )
      .map((entry) => entry.name)
      .toSorted();
    for (const name of names) {
      signal.throwIfAborted();
      yield* this.#repo(join(this.#cacheDir, name), repoId(name.slice(8)));
    }
  }

  async *#repo(folder: string, id: string): AsyncGenerator<Finding> {
    const refsOf = new Map<string, string[]>();
    const refs = join(folder, 'refs');
    try {
      for (const entry of await readdir(refs, {
        recursive: true,
        withFileTypes: true,
      })) {
        if (!entry.isFile()) continue;
        const path = join(entry.parentPath, entry.name);
        const commit = (await readFile(path, 'utf8')).trim();
        const ref = relative(refs, path).split(sep).join('/');
        refsOf.set(commit, [...(refsOf.get(commit) ?? []), ref]);
      }
    } catch (error) {
      // A repo that a tool downloaded by commit has no refs/.
      const problem = folderProblem(error, this.name, refs);
      if (problem !== undefined) yield problem;
    }

    const snapshots = join(folder, 'snapshots');
    let commits;
    try {
      commits = await readdir(snapshots, { withFileTypes: true });
    } catch (error) {
      const problem = folderProblem(error, this.name, snapshots);
      if (problem !== undefined) yield problem;
      return;
    }
    for (const commit of commits
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted()) {
      const revision = join(snapshots, commit);
      let files: string[];
      try {
        files = (
          await readdir(revision, { recursive: true, withFileTypes: true })
        )
          .filter((entry) => entry.isFile() || entry.isSymbolicLink())
          .map((entry) => join(entry.parentPath, entry.name))
          .toSorted();
      } catch (error) {
        const problem = folderProblem(error, this.name, revision);
        if (problem !== undefined) yield problem;
        continue;
      }
      yield* quantizations(
        source,
        revisionId(id, commit, refsOf.get(commit) ?? []),
        files,
      );
    }
  }
}

/**
 * The id of a revision: the repo's own for the commit that `main` names, else
 * `<repo>@<ref>` with the first other ref that names it by code units
 * (`org/repo@refs/pr/1`), else `<repo>@<short commit>`.
 */
function revisionId(
  id: string,
  commit: string,
  refs: readonly string[],
): string {
  if (refs.includes('main')) return id;
  const [first] = refs.toSorted();
  return `${id}@${first ?? commit.slice(0, shortCommit)}`;
}
