import { ProgramNotFoundError } from '@zukhruf/process';

import type { CommitMsg } from './commit-message.ts';
import type { StagedCommit } from './commit.ts';
import { changedApiReports } from './shipped-paths.ts';
import { type Outcome, Step } from './step.ts';
import { matches } from './tree.ts';

// The trailer key, in lower case: git reads trailer keys without case.
const TRAILER = 'consumers';

// An entry of the trailer: `<repo>#<id>`, the name of a repo of agent-backlog
// and the id of an item there.
const ENTRY = /^(?<repo>[^\s#]+)#(?<id>[1-9]\d*)$/v;

interface BacklogItem {
  readonly id: number;
  readonly repositoryName: string;
  readonly gitCommonDirectory: string;
}

// Stops a commit that changes the public API of a published package, an API
// report of a project of the repo's nx release group, unless its message
// names, in a `Consumers` trailer, the agent-backlog item that it filed in
// each repo that uses the package, so each consumer gets the migration as
// work (ADR 0013). `Consumers: none` says that no repo uses the change. Each
// item must exist in the repo that the trailer names, and that repo is not
// the one of the commit. A merge answers only for a report that differs from
// every parent, as each merged commit carries its own trailer. The step cannot
// tell whether the list is complete: a package does not know its consumers.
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
    const ask =
      'File an item in each repo that uses it and name them in a trailer: Consumers: meddit#8123, elt#8124. A package that no repo uses yet, or a change that no consumer reads (a new export), needs no item: say so in the trailer: Consumers: none';
    const entries = message.trailers
      .filter(({ key }) => key.toLowerCase() === TRAILER)
      .flatMap(({ value }) => value.split(','))
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
    if (entries.length === 0) return this.fail(`${changes} ${ask}`);
    if (entries.length === 1 && entries[0]?.toLowerCase() === 'none')
      return this.pass('the trailer says no repo uses the change');

    const named: {
      readonly entry: string;
      readonly repo: string;
      readonly id: number;
    }[] = [];
    const problems: string[] = [];
    for (const entry of entries) {
      const groups = ENTRY.exec(entry)?.groups;
      if (groups?.repo === undefined || groups.id === undefined)
        problems.push(
          `The trailer names "${entry}", which is not <repo>#<id>.`,
        );
      else named.push({ entry, repo: groups.repo, id: Number(groups.id) });
    }
    let items: readonly BacklogItem[];
    try {
      items = await backlogItems(
        commit,
        named.map(({ id }) => id),
      );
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
    for (const { entry, repo, id } of named) {
      const item = items.find((candidate) => candidate.id === id);
      if (item === undefined)
        problems.push(
          `The trailer names ${entry}, which agent-backlog does not have.`,
        );
      else if (item.gitCommonDirectory === own)
        problems.push(
          `The trailer names ${entry}, whose item is in this repo, not in a repo that uses the package.`,
        );
      else if (item.repositoryName !== repo)
        problems.push(
          `The trailer names ${entry}, whose item is in ${item.repositoryName}, not in ${repo}.`,
        );
    }
    if (problems.length > 0)
      return this.fail(`${changes} ${problems.join(' ')} ${ask}`);
    return this.pass(
      'each item of the Consumers trailer is in the repo that it names',
    );
  }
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
    'repositoryName' in value &&
    typeof value.repositoryName === 'string' &&
    'gitCommonDirectory' in value &&
    typeof value.gitCommonDirectory === 'string'
  );
}
