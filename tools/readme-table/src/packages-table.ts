import { matchesGlob } from 'node:path';

import { format, resolveConfig } from 'prettier';

import { Command, ExitError } from '@zukhruf/process';

export const START = '<!-- packages-table:start -->';
export const END = '<!-- packages-table:end -->';
export const STALE = [
  'The Packages table of README.md is not the one that the package.json descriptions give.',
  'Stage each changed package.json, run npx nx run readme-table:generate, and stage README.md. A package states what it does in its package.json description.',
].join('\n');

interface Row {
  readonly name: string;
  readonly folder: string;
  readonly description: string;
  readonly private: boolean;
  // The nx-migrations.packageGroup of an Nx plugin: the packages that
  // nx migrate moves with it.
  readonly packageGroup: readonly string[] | undefined;
}

// The files that the table reads: the staged tree of a commit, or the index of
// a checkout. Never the disk: a package that another session has on disk but
// did not stage never enters someone else's table.
export interface Files {
  entries(globs: readonly string[]): readonly { readonly path: string }[];
  read(path: string): Promise<string | undefined>;
}

// The README with its Packages table rebuilt from the package.json of each
// workspace package, so a package's description is the one home of its text.
// `configFile` is where Prettier resolves its config from.
export async function generatedReadme(
  files: Files,
  readme: string,
  configFile: string,
): Promise<string> {
  const start = readme.indexOf(START);
  const end = readme.indexOf(END);
  if (start === -1 || end < start)
    throw new Error(`README.md has no ${START} … ${END} section`);
  const rows = await packageRows(files);
  const table = [
    '| Package | What it does |',
    '| --- | --- |',
    ...rows.map(
      (row) =>
        `| [\`${row.name}\`](./${row.folder}) | ${row.description}${row.private ? ' Private: reached through a workspace path.' : ''} |`,
    ),
  ].join('\n');
  return format(
    `${readme.slice(0, start + START.length)}\n\n${table}\n\n${readme.slice(end)}`,
    { ...(await resolveConfig(configFile)), filepath: configFile },
  );
}

// What is wrong with the nx-migrations.packageGroup of the workspace's Nx
// plugin, or undefined when nothing is: the group names every package that is
// not private, the plugin aside, sorted, so a release's nx migrate moves each
// published package with the plugin. A workspace with no group has nothing to
// check.
export async function packageGroupDrift(
  files: Files,
): Promise<string | undefined> {
  const rows = await packageRows(files);
  const plugin = rows.find((row) => row.packageGroup !== undefined);
  if (plugin?.packageGroup === undefined) return undefined;
  const published = rows
    .filter((row) => !row.private && row !== plugin)
    .map((row) => row.name)
    .toSorted();
  const group = plugin.packageGroup;
  if (published.join('\n') === group.join('\n')) return undefined;
  const missing = published.filter((name) => !group.includes(name));
  const unpublished = group.filter((name) => !published.includes(name));
  const file = `${plugin.folder}/package.json`;
  return [
    `The nx-migrations.packageGroup of ${file} is not the packages that are not private, sorted by name, so nx migrate would not move them with ${plugin.name}.`,
    ...(missing.length > 0 ? [`Add: ${missing.join(', ')}`] : []),
    ...(unpublished.length > 0
      ? [
          `Remove, since no package that is not private has the name: ${unpublished.join(', ')}`,
        ]
      : []),
    ...(missing.length === 0 && unpublished.length === 0
      ? ['Sort the group by name.']
      : []),
    `Then stage ${file}.`,
  ].join('\n');
}

// The staged copy of a file: the version that a commit or a CI checkout holds.
export async function indexed(
  workspace: string,
  path: string,
): Promise<string> {
  return git(workspace, ['show', `:${path}`]);
}

// The index of the checkout at `workspace`, as Files: CI checks the README
// against what a commit or a checkout holds.
export async function indexFiles(workspace: string): Promise<Files> {
  const stdout = await git(workspace, ['ls-files', '-z']);
  const paths = new Set(stdout.split('\0').filter((path) => path !== ''));
  return {
    entries: (globs) =>
      [...paths]
        .filter((path) => globs.some((glob) => matchesGlob(path, glob)))
        .map((path) => ({ path })),
    read: async (path) =>
      paths.has(path) ? indexed(workspace, path) : undefined,
  };
}

// The workspaces of the root package.json say where packages live; apps have
// a table of their own.
async function packageRows(files: Files): Promise<Row[]> {
  const root = await files.read('package.json');
  if (root === undefined) throw new Error('the commit has no package.json');
  const globs = workspaces(root)
    .filter((glob) => glob.startsWith('packages/'))
    .map((glob) => `${glob}/package.json`);
  const rows: Row[] = [];
  for (const { path } of files.entries(globs)) {
    const source = await files.read(path);
    if (source !== undefined) rows.push(row(path, source));
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

function row(path: string, source: string): Row {
  const manifest: unknown = JSON.parse(source);
  if (
    typeof manifest === 'object' &&
    manifest !== null &&
    'name' in manifest &&
    typeof manifest.name === 'string' &&
    'description' in manifest &&
    typeof manifest.description === 'string'
  )
    return {
      name: manifest.name,
      folder: path.slice(0, -'/package.json'.length),
      description: manifest.description,
      private: 'private' in manifest && manifest.private === true,
      packageGroup: packageGroup(manifest),
    };
  throw new Error(`${path} needs a name and a description`);
}

function packageGroup(manifest: object): readonly string[] | undefined {
  if (
    !('nx-migrations' in manifest) ||
    typeof manifest['nx-migrations'] !== 'object' ||
    manifest['nx-migrations'] === null ||
    !('packageGroup' in manifest['nx-migrations'])
  )
    return undefined;
  const group = manifest['nx-migrations'].packageGroup;
  if (
    Array.isArray(group) &&
    group.every((name): name is string => typeof name === 'string')
  )
    return group;
  throw new Error('nx-migrations.packageGroup needs to be an array of names');
}

function workspaces(source: string): string[] {
  const manifest: unknown = JSON.parse(source);
  if (
    typeof manifest === 'object' &&
    manifest !== null &&
    'workspaces' in manifest &&
    Array.isArray(manifest.workspaces)
  )
    return manifest.workspaces.filter(
      (glob): glob is string => typeof glob === 'string',
    );
  throw new Error('the root package.json has no workspaces array');
}

export async function git(
  workspace: string,
  args: readonly string[],
): Promise<string> {
  const run = await new Command('git', args, {
    env: process.env,
    clock: globalThis,
    cwd: workspace,
  }).run();
  if (run.exitCode !== 0) throw new ExitError('git', run);
  return run.stdout;
}
