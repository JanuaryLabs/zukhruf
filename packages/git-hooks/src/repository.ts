import { readFile } from 'node:fs/promises';

import { CommitMessage } from './commit-message.ts';
import { gitIn } from './git.ts';
import { Tree } from './tree.ts';

// The repo at `root`, which git reads with `environment`: its objects, and
// its config, which says how git reads a commit message (`core.commentChar`,
// `trailer.*`). As in libgit2, a tree is looked up in its repository
// (`git_tree_lookup`).
export class Repository {
  readonly #root: string;
  readonly #environment: NodeJS.ProcessEnv;

  constructor(root: string, environment: NodeJS.ProcessEnv) {
    this.#root = root;
    this.#environment = environment;
  }

  async tree(id: string): Promise<Tree> {
    const git = gitIn(this.#root, this.#environment);
    return new Tree(
      id,
      git,
      await git('ls-tree', '-r', '-z', '--full-tree', id),
    );
  }

  // The commit message that git gave the commit-msg hook in `file`.
  async commitMessage(file: string): Promise<CommitMessage> {
    const text = await gitIn(
      this.#root,
      this.#environment,
      await readFile(file, 'utf8'),
    )('stripspace', '--strip-comments');
    // The input is a commit message, not a patch, so `--no-divider`: a "---"
    // line of the body does not end the message.
    const trailers = await gitIn(this.#root, this.#environment, text)(
      'interpret-trailers',
      '--parse',
      '--no-divider',
    );
    return new CommitMessage(text, trailers);
  }
}
