import type { CommitMessage } from './commit-message.ts';

// The message as nx release of the repo reads it, with the parser of the
// repo's own nx (ADR 0003), or null when nx reads nothing in it. The body is
// what nx gets from `git log --format=%b`: the message after its first
// paragraph.
export async function conventionalCommit(message: CommitMessage) {
  const { parseGitCommit } =
    await import('nx/src/command-line/release/utils/git.js');
  return parseGitCommit({
    message: message.subject,
    body: message.text.split('\n\n').slice(1).join('\n\n'),
    shortHash: '',
    author: { name: '', email: '' },
  });
}
