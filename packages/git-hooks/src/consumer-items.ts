import { ProgramNotFoundError } from '@zukhruf/process';

import type { CommitMsg } from './commit-message.ts';
import type { StagedCommit } from './commit.ts';
import { type RegisteredRepo, registeredRepos } from './registered-repos.ts';
import { changedApiReports } from './shipped-paths.ts';
import { type Outcome, Step } from './step.ts';
import { matches } from './tree.ts';

// The trailer key, in lower case: git reads trailer keys without case.
const TRAILER = 'consumers';

// An entry of the trailer: `#<id>`, the id of an item of agent-backlog. An id is
// unique across its repos, so the entry names no repo, which the message of a
// public repo would show to everyone.
const ENTRY = /^#(?<id>[1-9]\d*)$/v;

interface BacklogItem {
  readonly id: number;
  readonly gitCommonDirectory: string;
}

// Stops a commit that changes the public API of a published package, an API
// report of a project of the repo's nx release group, unless its message
// names, in a `Consumers` trailer, the agent-backlog item that it filed in
// each repo that uses the package, so each consumer gets the migration as
// work (ADR 0013). `Consumers: none` says that no repo uses the change. Each
// item must exist, in another repo than the one of the commit. A merge answers
// only for a report that differs from every parent, as each merged commit
// carries its own trailer. The step names the repos that use the package and
// does not ask for an item in each, as most changes touch only some of them.
export class ConsumerItems extends Step<CommitMsg> {
  readonly name = 'consumers';

  async run({ message, commit }: CommitMsg): Promise<Outcome> {
    const ownReports = (await commit.ownPaths()).filter((path) =>
      matches(path, ['**/etc/*.api.md']),
    );
    // Asking nx costs a second; a commit with no report path skips it.
    if (ownReports.length === 0) return this.pass('no API report changes');
    const reports = (await changedApiReports(commit))
      .map(({ packageName, paths }) => ({
        packageName,
        paths: paths.filter((path) => ownReports.includes(path)),
      }))
      .filter(({ paths }) => paths.length > 0);
    if (reports.length === 0)
      return this.pass('no API report of a published package changes');
    const changes = `this commit changes the public API of ${new Intl.ListFormat('en-GB').format(reports.map(({ packageName, paths }) => `${packageName} (${paths.join(', ')})`))}.`;
    const usage = await describeUsers(
      commit,
      reports.map(({ packageName }) => packageName),
    );
    const ask = `${usage}File an item in each repo that must change for it and give the ids in a trailer: Consumers: #8123, #8124. A change that no repo reads, such as a new export, needs no item: say so in the trailer: Consumers: none`;
    const entries = message.trailers
      .filter(({ key }) => key.toLowerCase() === TRAILER)
      .flatMap(({ value }) => value.split(','))
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
    if (entries.length === 0) return this.fail(`${changes} ${ask}`);
    if (entries.length === 1 && entries[0]?.toLowerCase() === 'none')
      return this.pass(
        `the trailer says no repo must change. ${usage}`.trimEnd(),
      );

    const ids: number[] = [];
    const problems: string[] = [];
    for (const entry of entries) {
      const id = ENTRY.exec(entry)?.groups?.id;
      if (id === undefined)
        problems.push(`The trailer names "${entry}", which is not #<id>.`);
      else ids.push(Number(id));
    }
    let items: readonly BacklogItem[];
    try {
      items = await backlogItems(commit, ids);
    } catch (error) {
      // Without the CLI the step checks the form of the trailer only, so a
      // commit works on a machine with no agent-backlog (Ezz, 2026-12-15).
      if (error instanceof ProgramNotFoundError) {
        if (problems.length > 0)
          return this.fail(`${changes} ${problems.join(' ')} ${ask}`);
        return this.pass(
          `the Consumers trailer names ${entries.join(', ')}; no agent-backlog is on the PATH, so its items are not checked`,
        );
      }
      throw error;
    }
    const own = await commit.gitCommonDirectory();
    for (const id of ids) {
      const item = items.find((candidate) => candidate.id === id);
      if (item === undefined)
        problems.push(
          `The trailer names #${String(id)}, which agent-backlog does not have.`,
        );
      else if (item.gitCommonDirectory === own)
        problems.push(
          `The trailer names #${String(id)}, whose item is in this repo, not in a repo that uses the package.`,
        );
    }
    if (problems.length > 0)
      return this.fail(`${changes} ${problems.join(' ')} ${ask}`);
    return this.pass(
      `each item of the Consumers trailer is in another repo. ${usage}`.trimEnd(),
    );
  }
}

// Which registered repos have one of the packages in a package.json of their
// HEAD, as a sentence. It is for the person who commits: no file and no message
// gets the names. A machine with no agent-backlog knows no repos.
async function describeUsers(
  commit: StagedCommit,
  packages: readonly string[],
): Promise<string> {
  const snapshot = await commit.snapshot();
  const own = await commit.gitCommonDirectory();
  let repos: readonly RegisteredRepo[];
  try {
    repos = await registeredRepos(snapshot);
  } catch (error) {
    if (error instanceof ProgramNotFoundError) return '';
    throw error;
  }
  const found = await Promise.all(
    repos
      .filter(({ gitCommonDirectory }) => gitCommonDirectory !== own)
      .map(async ({ name, gitCommonDirectory }) => {
        const { status } = await snapshot.run('git', [
          `--git-dir=${gitCommonDirectory}`,
          'grep',
          '--quiet',
          '--fixed-strings',
          ...packages.flatMap((each) => ['-e', `"${each}":`]),
          'HEAD',
          '--',
          ':(glob)**/package.json',
        ]);
        return { name, status };
      }),
  );
  const named = (matching: (status: number | null) => boolean) =>
    found
      .filter(({ status }) => matching(status))
      .map(({ name }) => name)
      .join(', ');
  const users = named((status) => status === 0);
  // git grep exits 1 when nothing matches, and 128 for a repo that is gone.
  const unread = named((status) => status !== 0 && status !== 1);
  return [
    users === '' ? 'No repo on this machine uses it. ' : `Used by: ${users}. `,
    unread === '' ? '' : `Not on this machine: ${unread}. `,
  ].join('');
}

// The items of agent-backlog of the ids that exist, in any repo: `items list
// --item` leaves out an id it does not have. A missing CLI throws the
// ProgramNotFoundError of @zukhruf/process.
async function backlogItems(
  commit: StagedCommit,
  ids: readonly number[],
): Promise<readonly BacklogItem[]> {
  if (ids.length === 0) return [];
  const snapshot = await commit.snapshot();
  const listed = await snapshot.run('agent-backlog', [
    'items',
    'list',
    '--item',
    [...new Set(ids)].join(','),
    '--json',
  ]);
  if (listed.status !== 0)
    throw new Error(
      `agent-backlog could not list the items of the Consumers trailer (exit ${String(listed.status)}):\n${listed.stderr.trimEnd()}`,
    );
  const parsed: unknown = JSON.parse(listed.stdout);
  if (!isItemList(parsed))
    throw new TypeError(
      `agent-backlog listed items that are not known: ${listed.stdout}`,
    );
  return parsed.items;
}

// The list document of `items list --json`: `{ "items": [ … ], "pagination":
// { "next": … } }`.
function isItemList(
  value: unknown,
): value is { readonly items: readonly BacklogItem[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'items' in value &&
    Array.isArray(value.items) &&
    value.items.every(isBacklogItem)
  );
}

function isBacklogItem(value: unknown): value is BacklogItem {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'number' &&
    'gitCommonDirectory' in value &&
    typeof value.gitCommonDirectory === 'string'
  );
}
