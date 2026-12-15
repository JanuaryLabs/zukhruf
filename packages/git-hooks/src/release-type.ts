import { posix } from 'node:path';

import type { CommitMsg } from './commit-message.ts';
import { shippedPaths } from './shipped-paths.ts';
import { type Outcome, Step } from './step.ts';

// Stops a commit that changes files a published package ships when nx release
// makes no version of its type, such as `test` or `docs`: the release then
// skips the commit, and npm never gets the change. The step asks the repo's
// own nx, so the types that make a version are those of the repo's release
// config, and a breaking change makes a version of any type, as nx release
// reads it.
export class ReleaseType extends Step<CommitMsg> {
  readonly name = 'release-type';

  async run({ message, commit }: CommitMsg): Promise<Outcome> {
    const { parseGitCommit } =
      await import('nx/src/command-line/release/utils/git.js');
    const parsed = parseGitCommit({
      message: message.subject,
      body: message.text.split('\n\n').slice(1).join('\n\n'),
      shortHash: '',
      author: { name: '', email: '' },
    });
    // nx gives the type __INVALID__ to a subject that is no conventional
    // header, such as that of a merge commit, whose commits carry their own
    // types.
    if (parsed === null || parsed.type === '__INVALID__')
      return this.skip('nx release reads no type in this subject');
    const shipped = await shippedPaths(commit);
    if (shipped === undefined) return this.pass('no shipped file');
    if (parsed.isBreaking || shipped.releasingTypes.includes(parsed.type))
      return this.pass(`the type "${parsed.type}" releases`);
    const packages = new Intl.ListFormat('en-GB').format(
      shipped.packages.map(
        ({ packageName, root, paths }) =>
          `${packageName} (${paths.map((path) => posix.relative(root, path)).join(', ')})`,
      ),
    );
    const types = new Intl.ListFormat('en-GB', { type: 'disjunction' }).format(
      shipped.releasingTypes,
    );
    return this.fail(
      `this commit changes shipped files of ${packages}, but its type "${parsed.type}" releases nothing, so npm never gets the change. Use ${types}, or commit the shipped files on their own.`,
    );
  }
}
