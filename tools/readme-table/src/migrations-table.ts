import type { Files } from './packages-table.ts';

export const MIGRATIONS = 'packages/nx/migrations.json';
export const NX_README = 'packages/nx/README.md';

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
