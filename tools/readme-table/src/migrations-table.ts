import { parseJson } from '@nx/devkit';

import { ExitError } from '@zukhruf/process';

import { type Files, git } from './packages-table.ts';

export const MIGRATIONS = 'packages/nx/migrations.json';
export const NX_README = 'packages/nx/README.md';

// Never moves: it is the last release whose versions an author wrote (#9986).
const LAST_HAND_NUMBERED = 'release/0.8.854';

type Entries<Entry> = Readonly<Record<string, Entry>>;

interface Migrations<Entry> {
  readonly generators: Entries<Entry>;
  readonly packageJsonUpdates: Entries<Entry>;
}

export type ReleasedMigrations = Migrations<{ readonly version: string }>;

// What is wrong with the migrations table of the Nx plugin's README, or
// undefined when nothing is: the table lists each migration of
// migrations.json, one row each, and no other. A row is a line of the
// README's `## migrations` section that starts with a backticked name. A
// workspace with no migrations.json has nothing to check.
export async function migrationsTableDrift(
  files: Files,
): Promise<string | undefined> {
  const source = await files.read(MIGRATIONS);
  if (source === undefined) return undefined;
  const migrations = generatorNames(source);
  const rows = tableRows((await files.read(NX_README)) ?? '');
  const missing = migrations.filter((name) => !rows.includes(name));
  const extra = rows.filter((name) => !migrations.includes(name));
  if (missing.length === 0 && extra.length === 0) return undefined;
  return [
    ...missing.map(
      (name) =>
        `${MIGRATIONS} has \`${name}\`, but the ${NX_README} migrations table has no row for it.`,
    ),
    ...extra.map(
      (name) =>
        `The ${NX_README} migrations table has a row for \`${name}\`, but ${MIGRATIONS} has no such migration.`,
    ),
    `Give each migration one row in the table, and stage ${MIGRATIONS} and ${NX_README}.`,
  ].join('\n');
}

// What is wrong with the versions of the checked migrations.json, or undefined
// when nothing is. `workspace` is the checkout whose git has the release tag.
export async function migrationVersionsDrift(
  files: Pick<Files, 'read'>,
  workspace: string,
): Promise<string | undefined> {
  const source = await files.read(MIGRATIONS);
  if (source === undefined) return undefined;
  const released = await releasedMigrations(workspace);
  if (released === undefined)
    return `The versions of ${MIGRATIONS} are checked against the tag ${LAST_HAND_NUMBERED}, which this checkout does not have: run \`git fetch --tags\`.`;
  return versionsDrift(source, released);
}

// Each released entry keeps its version, because a repo that is past a changed
// one skips the migration or runs it again. Each other entry has none, because
// only the release knows the version that it ships in.
export function versionsDrift(
  source: string,
  released: ReleasedMigrations,
): string | undefined {
  const migrations =
    parseJson<Partial<Migrations<{ readonly version?: string }>>>(source);
  const problems: string[] = [];
  for (const section of ['generators', 'packageJsonUpdates'] as const) {
    const entries = new Map(Object.entries(migrations[section] ?? {}));
    const base = new Map(Object.entries(released[section]));
    for (const [name, { version }] of base) {
      const entry = entries.get(name);
      if (entry === undefined) {
        problems.push(
          `${MIGRATIONS} has no \`${name}\` in \`${section}\`, which is released: put the entry back, with the version ${version}.`,
        );
      } else if (entry.version !== version) {
        let found = 'no version';
        if (entry.version !== undefined) found = `the version ${entry.version}`;
        problems.push(
          `${MIGRATIONS} has the released \`${name}\` with ${found}: put the version ${version} back.`,
        );
      }
    }
    for (const [name, { version }] of entries) {
      if (version === undefined || base.has(name)) continue;
      problems.push(
        `${MIGRATIONS} has \`${name}\` with the version ${version}: remove \`version\`: the release writes it.`,
      );
    }
  }
  return problems.length === 0 ? undefined : problems.join('\n');
}

// The migrations.json of the last hand-numbered release, or undefined when the
// checkout has no such tag.
async function releasedMigrations(
  workspace: string,
): Promise<ReleasedMigrations | undefined> {
  try {
    await git(workspace, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/tags/${LAST_HAND_NUMBERED}`,
    ]);
  } catch (error) {
    // With --quiet, rev-parse exits with 1 when the ref does not exist.
    if (error instanceof ExitError && error.end.exitCode === 1)
      return undefined;
    throw error;
  }
  return parseJson<ReleasedMigrations>(
    await git(workspace, [
      'show',
      `refs/tags/${LAST_HAND_NUMBERED}:${MIGRATIONS}`,
    ]),
  );
}

function generatorNames(source: string): string[] {
  const migrations: unknown = JSON.parse(source);
  if (
    typeof migrations === 'object' &&
    migrations !== null &&
    'generators' in migrations &&
    typeof migrations.generators === 'object' &&
    migrations.generators !== null
  )
    return Object.keys(migrations.generators);
  throw new Error(`${MIGRATIONS} needs a generators object`);
}

function tableRows(readme: string): string[] {
  const lines = readme.split('\n');
  const start = lines.indexOf('## migrations');
  if (start === -1) return [];
  const end = lines.findIndex(
    (line, index) => index > start && line.startsWith('## '),
  );
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .flatMap((line) => /^\|\s*`([^`]+)`\s*\|/.exec(line)?.[1] ?? []);
}
