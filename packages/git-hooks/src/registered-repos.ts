import type { Snapshot } from './snapshot/snapshot.ts';

export interface RegisteredRepo {
  readonly name: string;
  readonly gitCommonDirectory: string;
}

// Each repo of agent-backlog. A missing CLI throws the ProgramNotFoundError of
// @zukhruf/process.
export async function registeredRepos(
  snapshot: Snapshot,
): Promise<readonly RegisteredRepo[]> {
  const listed = await snapshot.run('agent-backlog', [
    'repos',
    'list',
    '--json',
  ]);
  if (listed.status !== 0)
    throw new Error(
      `agent-backlog could not list its repos (exit ${String(listed.status)}):\n${listed.stderr.trimEnd()}`,
    );
  const parsed: unknown = JSON.parse(listed.stdout);
  if (!isRepoList(parsed))
    throw new TypeError(
      `agent-backlog listed repos that are not known: ${listed.stdout}`,
    );
  return parsed.repositories;
}

// The list document of `repos list --json`: `{ "repositories": [ … ],
// "pagination": { "next": null } }`. The command has no option for a page, so
// a list that says it has a next page is not known.
function isRepoList(
  value: unknown,
): value is { readonly repositories: readonly RegisteredRepo[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.repositories) &&
    value.repositories.every(isRegisteredRepo) &&
    isRecord(value.pagination) &&
    value.pagination.next === null
  );
}

function isRegisteredRepo(value: unknown): value is RegisteredRepo {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    value.name !== '' &&
    typeof value.gitCommonDirectory === 'string'
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}
