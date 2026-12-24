import { readFile } from 'node:fs/promises';

import type { StagedCommit } from './commit.ts';
import { gitIn } from './git.ts';

export interface Trailer {
  readonly key: string;
  readonly value: string;
}

// The message of the commit that git is about to make, as the commit-msg hook
// gets it in a file. Git gives the hook the text before its cleanup, so the
// comment lines of the editor are still in it; the text here has none.
export class CommitMessage {
  readonly text: string;
  // The subject as `git log --format=%s` gives it, and as nx release reads
  // it: the first paragraph, with its lines joined by spaces.
  readonly subject: string;
  // The trailers as git reads them, in their order, with their keys as
  // written: a folded value is on one line.
  readonly trailers: readonly Trailer[];

  private constructor(text: string, trailers: readonly Trailer[]) {
    this.text = text;
    this.subject = (text.split('\n\n')[0] ?? '').split('\n').join(' ');
    this.trailers = trailers;
  }

  static async read(
    root: string,
    environment: NodeJS.ProcessEnv,
    file: string,
  ): Promise<CommitMessage> {
    const text = await gitIn(
      root,
      environment,
      await readFile(file, 'utf8'),
    )('stripspace', '--strip-comments');
    // `--parse` prints each trailer as `key: value`. The input is a commit
    // message, not a patch, so `--no-divider`: a "---" line of the body does
    // not end the message.
    const trailers = await gitIn(root, environment, text)(
      'interpret-trailers',
      '--parse',
      '--no-divider',
    );
    return new CommitMessage(
      text,
      trailers
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => {
          const separator = line.indexOf(': ');
          return {
            key: line.slice(0, separator),
            value: line.slice(separator + 2),
          };
        }),
    );
  }
}

// The subject of a commit-msg step: the message, and the staged commit that
// git makes with it. Git runs the commit-msg hook with the index of the commit
// in GIT_INDEX_FILE, so the staged commit is the one that git is about to make.
// It has no generate: git commits the index after the hook, and nothing
// restages it.
export interface CommitMsg {
  readonly message: CommitMessage;
  readonly commit: StagedCommit;
}
