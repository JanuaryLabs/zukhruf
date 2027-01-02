import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import wordListPath from 'word-list';

import { isErrno } from '@zukhruf/fs';
import { ProgramNotFoundError } from '@zukhruf/process';

import type { CommitMessage, CommitMsg } from './commit-message.ts';
import type { StagedCommit } from './commit.ts';
import { patchLines } from './patch.ts';
import type { Snapshot } from './snapshot/snapshot.ts';
import { type Outcome, Step } from './step.ts';

// The most places that the failure shows for one name.
const SHOWN = 10;

// A name of at most this many characters is an ordinary word.
const SHORT = 3;

const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;

export interface NoOutsideNamesOptions {
  // The repos that this repo uses with no dependency in a package.json, by
  // their agent-backlog name.
  readonly uses?: readonly string[];
}

type Manifest = Readonly<Record<string, unknown>>;

interface RegisteredRepo {
  readonly name: string;
  readonly gitCommonDirectory: string;
}

// An outside name in a text. A qualified mention, `<name>#<digits>` or
// `<parent folder>/<name>`, names the repo also when the name is a word.
interface Mention {
  readonly name: string;
  readonly qualified: boolean;
}

// A mention that the commit adds, or one that it removes.
interface Change extends Mention {
  readonly change: 'added' | 'removed';
  readonly path: string;
  readonly place: string;
}

interface Place {
  readonly name: string;
  readonly place: string;
}

// Stops a commit that adds the name of an outside repo, one that the repo of
// the commit does not depend on, to its message or its content (ADR 0014).
// The names come from agent-backlog. An edited or moved line that already had
// the name passes: the commit may not raise the number of mentions. A merge
// answers only for its message, as each merged commit answered for its content.
export class NoOutsideNames extends Step<CommitMsg> {
  readonly name = 'outside-names';
  readonly #uses: readonly string[];

  constructor({ uses = [] }: NoOutsideNamesOptions = {}) {
    super();
    this.#uses = uses;
  }

  async run({ message, commit }: CommitMsg): Promise<Outcome> {
    const snapshot = await commit.snapshot();
    let repos: readonly RegisteredRepo[];
    try {
      repos = await registeredRepos(snapshot);
    } catch (error) {
      if (error instanceof ProgramNotFoundError)
        return this.pass(
          'no agent-backlog is on the PATH, so the names of outside repos are not checked',
        );
      throw error;
    }
    const own = await commit.gitCommonDirectory();
    const allowed = new Set([
      'agent-backlog',
      ...this.#uses,
      ...repos
        .filter(({ gitCommonDirectory }) => gitCommonDirectory === own)
        .map(({ name }) => name),
    ]);
    const mentions = mentionFinder(
      repos.filter(({ name }) => !allowed.has(name)),
    );

    const inMessage = messageLines(message).flatMap((line) =>
      mentions(line).map((mention) => ({
        ...mention,
        place: `message: ${line.trim()}`,
      })),
    );
    const inContent = (await commit.isMerge())
      ? []
      : await contentChanges(commit, snapshot, mentions);
    const words = await ordinaryWords(
      [...inMessage, ...inContent]
        .filter(({ qualified }) => !qualified)
        .map(({ name }) => name),
    );
    const counts = ({ name, qualified }: Mention) =>
      qualified || !words.has(name);
    const places: readonly Place[] = [
      ...inMessage.filter(counts),
      ...raised(inContent.filter(counts)),
    ];
    // Each package.json is read only for a commit that would stop.
    const known =
      places.length === 0
        ? new Set<string>()
        : await namesOfManifests(commit, snapshot);
    const outside = Map.groupBy(
      places.filter(({ name }) => !known.has(name)),
      ({ name }) => name,
    );
    if (outside.size === 0) return this.pass('no new name of an outside repo');
    return this.fail(
      [
        'This commit names repos that this repo does not depend on:',
        ...[...outside].flatMap(([name, found]) => placeLines(name, found)),
        'Describe the lesson without the project, such as "an app with a large table". Write a backlog item as its bare #id, which is unique across repos.',
        'Add a repo to `uses` of NoOutsideNames only when this repo really uses it, and never a private repo in the file of a public one.',
      ].join('\n'),
    );
  }
}

function placeLines(name: string, found: readonly Place[]): string[] {
  const places = [...new Set(found.map(({ place }) => place))];
  const lines = places.slice(0, SHOWN).map((place) => `  ${name}  ${place}`);
  if (places.length > SHOWN)
    lines.push(`  ${name}  and ${String(places.length - SHOWN)} more`);
  return lines;
}

// The lines of the message without its trailers, as a trailer such as
// `Consumers` must name repos. Git reads trailers from the last paragraph, and
// a line that starts with a space continues the trailer above it.
function messageLines({ text, trailers }: CommitMessage): string[] {
  const lines = text.trimEnd().split('\n');
  const start = lines.findLastIndex((line) => line.trim() === '') + 1;
  const keys = new Set(trailers.map(({ key }) => key));
  let inTrailer = false;
  return lines.filter((line, index) => {
    if (index < start) return true;
    if (!/^\s/v.test(line))
      inTrailer = keys.has(line.split(':', 1)[0]?.trimEnd() ?? '');
    return !inTrailer;
  });
}

// Finds the mentions of the repos in a text: each name as a whole token, as
// written or with its first letter in upper case. A name inside a longer
// hyphenated name is not a mention, and neither is the package of a scope,
// `@scope/<name>`, or a module in a path, `sql/<name>.ts`. A page such as
// `docs/<name>.md` is one, as it is about the repo.
function mentionFinder(
  repos: readonly RegisteredRepo[],
): (text: string) => Mention[] {
  if (repos.length === 0) return () => [];
  const names = new Map<string, string>();
  const parents = new Map<string, Set<string>>();
  for (const { name, gitCommonDirectory } of repos) {
    names.set(name.charAt(0).toUpperCase() + name.slice(1), name);
    const parent = basename(dirname(dirname(gitCommonDirectory)));
    parents.set(name, (parents.get(name) ?? new Set()).add(parent));
  }
  for (const { name } of repos) names.set(name, name);
  const token = new RegExp(
    String.raw`(?<![\p{L}\p{N}_\-])(?:${[...names.keys()].map((name) => RegExp.escape(name)).join('|')})(?![\p{L}\p{N}_\-])`,
    'gv',
  );
  return (text) =>
    [...text.matchAll(token)].flatMap(({ 0: written, index }) => {
      const name = names.get(written);
      if (name === undefined) return [];
      const before = text.slice(0, index);
      const after = text.slice(index + written.length);
      if (/@[\w\-]+\/$/v.test(before)) return [];
      if (before.endsWith('/') && /^\.[cm]?[jt]sx?\b/v.test(after)) return [];
      const qualified =
        /^#\d/v.test(after) ||
        [...(parents.get(name) ?? [])].some(
          (parent) =>
            before.endsWith(`${parent}/`) &&
            !/[\p{L}\p{N}_\-]$/v.test(before.slice(0, -parent.length - 1)),
        );
      return [{ name, qualified }];
    });
}

// The mentions that the commit adds and removes, in the lines and in the paths
// of its files. A line that the commit keeps has the same mentions before and
// after, so the difference of the two counts needs only the changed lines. The
// snapshot is a checkout of the staged commit, whose parent is HEAD.
async function contentChanges(
  commit: StagedCommit,
  snapshot: Snapshot,
  mentions: (text: string) => Mention[],
): Promise<Change[]> {
  const patch = await snapshot.run('git', [
    '-c',
    'core.quotePath=false',
    'diff-tree',
    '--root',
    '--no-commit-id',
    '--patch',
    '--unified=0',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    'HEAD',
    '--',
    ':(exclude,glob)**/package-lock.json',
  ]);
  if (patch.status !== 0)
    throw new Error(
      `git could not show the staged changes (exit ${String(patch.status)}):\n${patch.stderr.trimEnd()}`,
    );
  const inLines = patchLines(patch.stdout).flatMap(
    ({ change, path, number, text }) =>
      mentions(text).map((mention) => ({
        ...mention,
        change,
        path,
        place: `${path}:${String(number)}`,
      })),
  );
  const inPaths = (await commit.changes())
    .filter(
      ({ change, path }) =>
        (change === 'added' || change === 'deleted') &&
        basename(path) !== 'package-lock.json',
    )
    .flatMap(({ change, path }) =>
      mentions(path).map((mention) => ({
        ...mention,
        change: change === 'added' ? ('added' as const) : ('removed' as const),
        path,
        place: `path ${path}`,
      })),
    );
  return [...inPaths, ...inLines];
}

// The places of each name that the commit mentions more often than HEAD does,
// in the files that mention it more often.
function raised(changes: readonly Change[]): Place[] {
  return [...Map.groupBy(changes, ({ name }) => name).values()]
    .filter(rises)
    .flatMap((ofName) =>
      [...Map.groupBy(ofName, ({ path }) => path).values()]
        .filter(rises)
        .flat()
        .filter(({ change }) => change === 'added'),
    );
}

function rises(changes: readonly Change[]): boolean {
  const added = changes.filter(({ change }) => change === 'added').length;
  return added > changes.length - added;
}

// The names that are ordinary words: short ones, the English months and
// weekdays, which word-list leaves out, and the words of word-list.
async function ordinaryWords(
  names: readonly string[],
): Promise<ReadonlySet<string>> {
  const month = new Intl.DateTimeFormat('en', {
    month: 'long',
    timeZone: 'UTC',
  });
  const weekday = new Intl.DateTimeFormat('en', {
    weekday: 'long',
    timeZone: 'UTC',
  });
  const dates = new Set(
    Array.from({ length: 12 }, (_, index) => [
      month.format(Date.UTC(2024, index, 1)),
      weekday.format(Date.UTC(2024, 0, index + 1)),
    ])
      .flat()
      .map((name) => name.toLowerCase()),
  );
  const isOrdinary = (name: string) =>
    name.length <= SHORT || dates.has(name.toLowerCase());
  const unique = new Set(names);
  const ordinary = new Set([...unique].filter(isOrdinary));
  const rest = unique.difference(ordinary);
  if (rest.size === 0) return ordinary;
  const words = `\n${await readFile(wordListPath, 'utf8')}\n`;
  return ordinary.union(
    new Set(
      [...rest].filter((name) => words.includes(`\n${name.toLowerCase()}\n`)),
    ),
  );
}

// The names that the package.json files allow. The repo's own packages and its
// direct dependencies, by their name and their scope: an outside repo can have
// the same name, and here the word means the package. The repos behind the
// dependencies: the last segment of `repository` in the installed package. The
// files of HEAD count too, as the commit that removes a dependency names it.
async function namesOfManifests(
  commit: StagedCommit,
  snapshot: Snapshot,
): Promise<ReadonlySet<string>> {
  const names = new Set<string>();
  const installed = new Set<string>();
  const collect = (folder: string, manifest: Manifest | undefined) => {
    if (typeof manifest?.name === 'string') names.add(basename(manifest.name));
    for (const section of DEPENDENCY_SECTIONS) {
      const dependencies = manifest?.[section];
      if (!isRecord(dependencies)) continue;
      for (const name of Object.keys(dependencies)) {
        for (const part of name.replace('@', '').split('/')) names.add(part);
        for (const parent of ['', folder])
          installed.add(join(commit.installRoot, parent, 'node_modules', name));
      }
    }
  };
  await Promise.all([
    ...(await commit.tree())
      .entries(['**/package.json'])
      .map(async ({ path }) => {
        collect(dirname(path), await readManifest(join(snapshot.folder, path)));
      }),
    // The parent of the staged commit is HEAD. An added file has no old copy.
    ...(await commit.changes())
      .filter(({ path }) => basename(path) === 'package.json')
      .map(async ({ path }) => {
        const old = await snapshot.run('git', ['show', `HEAD^:${path}`]);
        if (old.status === 0) collect(dirname(path), parseManifest(old.stdout));
      }),
  ]);
  await Promise.all(
    [...installed].map(async (folder) => {
      const repository = (await readManifest(join(folder, 'package.json')))
        ?.repository;
      const url = isRecord(repository) ? repository.url : repository;
      if (typeof url === 'string')
        names.add(basename(url.split('#', 1)[0] ?? '', '.git'));
    }),
  );
  return names;
}

// The package.json at `path`, or undefined when no file is there.
async function readManifest(path: string): Promise<Manifest | undefined> {
  try {
    return parseManifest(await readFile(path, 'utf8'));
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
}

// Undefined for a text that is no JSON object, such as the template of a
// generator.
function parseManifest(text: string): Manifest | undefined {
  try {
    const manifest: unknown = JSON.parse(text);
    return isRecord(manifest) ? manifest : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function isRecord(value: unknown): value is Manifest {
  return typeof value === 'object' && value !== null;
}

// Each repo of agent-backlog. A missing CLI throws the ProgramNotFoundError of
// @zukhruf/process.
async function registeredRepos(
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
