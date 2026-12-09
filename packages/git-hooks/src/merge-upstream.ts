import { posix } from 'node:path';

import type { Push } from './push.ts';
import { type Outcome, Step } from './step.ts';

// Brings the branch that HEAD is on up to its branch on the remote of the
// push, so no human and no agent runs git pull. The step fetches the remote
// branch, and when the branch lacks a commit of it, merges it as `git pull
// --no-rebase` does, without the index or the working tree, places each
// changed file that is still the old copy, runs `npm ci` where a lockfile
// changed, and stops the push one time: git fixed the pushed commits before
// the hook ran, so the next push sends the merge. A conflict, or a file that
// the merge changes with changes that are not committed, stops the push and
// writes nothing, as does a remote history that was rewritten: a remote
// branch that shares no history with the branch, that dropped commits that
// the branch holds, or that holds rewritten twins of its commits; so does an
// index whose lock another git command holds the whole time. When git
// cannot fetch, the push names a URL or sends the branch to another remote
// ref, or the branch moves while the step runs, it skips (ADR 0008).
export class MergeUpstream extends Step<Push> {
  readonly name = 'pull';

  async run(push: Push): Promise<Outcome> {
    const branch = await push.checkedOut();
    if (branch === undefined) return this.skip('skipped: HEAD is on no branch');
    const name = branch.ref.replace(/^refs\/heads\//, '');
    // git gives the hook the URL as both arguments when the push names a URL
    // instead of a remote: there is no remote-tracking ref to fetch into.
    if (push.remote.name === push.remote.url)
      return this.skip(
        'skipped: the push names a URL, not a remote; nothing to fetch into',
      );
    // git gives the hook no line for a ref that it will refuse as behind, so
    // an empty input can be a push of the branch. A push that names other
    // refs only, such as a stash branch or a tag, is not this step's, nor is
    // a push of the branch to a remote ref of another name, such as
    // `git push origin main:release`. git writes the local ref `HEAD` for
    // `git push origin HEAD`, `HEAD:main` and `@`: the branch that HEAD is on,
    // which `checkedOut` read.
    const sends = push.updates.filter(
      (update) =>
        update.kind !== 'delete' &&
        (update.localRef === branch.ref || update.localRef === 'HEAD'),
    );
    if (push.updates.length > 0 && sends.length === 0)
      return this.skip(`skipped: the push does not send ${name}`);
    if (
      sends.length > 0 &&
      !sends.some((update) => update.remoteRef === branch.ref)
    )
      return this.skip(
        `skipped: the push sends ${name} to ${sends.map(({ remoteRef }) => remoteRef).join(', ')}, not to ${branch.ref}`,
      );
    const line = sends.find((update) => update.remoteRef === branch.ref);
    if (line !== undefined && (await push.forced(line)))
      return this.skip(`skipped: a forced push of ${name}`);
    const upstream = `${push.remote.name}/${name}`;
    const result = await push.mergeUpstream(branch);
    const commits = (count: number) =>
      `${count} ${count === 1 ? 'commit' : 'commits'}`;
    const resync = `Merging would bring the old history back; move this checkout onto ${upstream} instead (re-sync).`;
    switch (result.kind) {
      case 'fetchFailed':
        return this.skip(
          `skipped: git fetch of ${upstream} failed; the push goes on: ${result.reason}`,
        );
      case 'current':
        return this.pass(`up to date with ${upstream}`);
      case 'conflict':
        return this.fail(
          [
            `${upstream} has ${commits(result.count)} that ${name} lacks, and the merge conflicts in these files, so nothing is written; run git pull --no-rebase, resolve them, commit, and push again:`,
            ...result.paths.map((path) => `  ${path}`),
          ].join('\n'),
        );
      case 'uncommitted':
        return this.fail(
          [
            `${upstream} has commits that ${name} lacks, but the merge changes these files, which have changes that are not committed; commit or drop them, then push again:`,
            ...result.paths.map((path) => `  ${path}`),
          ].join('\n'),
        );
      case 'unrelated':
        return this.fail(
          `${upstream} shares no history with ${name}: the remote history was rewritten. ${resync}`,
        );
      case 'rewritten':
        return this.fail(
          `${name} holds ${commits(result.count)} that ${upstream} dropped or rewrote: the remote history was rewritten. ${resync}`,
        );
      case 'moved':
        return this.skip(
          `skipped: ${name} moved while the step ran, so nothing is merged: ${result.reason}`,
        );
      case 'busy':
        return this.fail(
          'the index is busy (another git command holds index.lock); nothing was merged; push again',
        );
      case 'merged':
      case 'fastForwarded': {
        const placed = result.placed.filter(
          (path) => posix.basename(path) === 'package-lock.json',
        );
        const folders =
          placed.length === 0
            ? []
            : (await push.lockfileFolders(result.sha)).filter((folder) =>
                placed.includes(posix.join(folder, 'package-lock.json')),
              );
        const installed = await push.installWorkingTree(folders);
        const done =
          result.kind === 'merged'
            ? `merged ${commits(result.count)} from ${upstream} as ${result.sha.slice(0, 7)}`
            : `fast-forwarded ${commits(result.count)} from ${upstream} to ${result.sha.slice(0, 7)}`;
        return this.fail(
          [
            `${done}; push again`,
            ...result.notices,
            ...installed.flatMap(({ status, stderr }, index) =>
              status === 0
                ? []
                : [`npm ci failed in ${folders[index] ?? ''}:${stderr.trim()}`],
            ),
          ].join('\n'),
        );
      }
    }
  }
}
