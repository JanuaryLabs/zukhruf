import { type Tree, formatFiles } from '@nx/devkit';
import { isScalar, parseDocument } from 'yaml';

import { gitignore } from '../../generators/init/files.ts';
import { ignoreClient } from '../../generators/prisma/generator.ts';
import { clientGitignore } from '../../generators/sdk-it/files.ts';
import { composeDevYml } from '../update-0-8-843/written-before-stack-database.ts';
import { projectRootsWith } from '../workspace.ts';

const composePath = 'compose.dev.yml';

/** What each release before this migration wrote. A later image of the generator is no sign of its file here. */
const generatedImage = 'postgres:18-alpine';

const isComment = (line: string) => line.startsWith('#');

// init wrote the lines of the client too, up to ADR 0047.
const initHeadings = new Set(
  `${gitignore}${clientGitignore}`.split('\n').filter(isComment),
);

/**
 * #5541, ADR 0012: a workspace that ran the prisma generator before gets the
 * two texts that it writes now. In .gitignore, the line of each generated
 * client goes under the heading that all db packages share. In
 * compose.dev.yml, the database name gets quotes, so YAML reads a name such
 * as null as a string. That edit is at the position that yaml gives, so every
 * other byte of the file stays (ADR 0017, #6858).
 */
export default async function groupPrismaClientsAndQuoteDatabase(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const roots = projectRootsWith(tree, 'prisma.config.ts');
  if (roots.length === 0) return { nextSteps: [] };
  groupClients(tree, roots);
  return { nextSteps: await quoteDatabase(tree) };
}

/**
 * The generator wrote the line at the end of the file, so it stands under a
 * heading of init, under none, or under the section of the repo that was last.
 * It moves from the first two. Under any other heading it stays, because a
 * person can have put it there, and a rerun of the generator leaves it too.
 */
function groupClients(tree: Tree, roots: string[]): void {
  const lines = (tree.read('.gitignore', 'utf-8') ?? '').split('\n');
  const moved = lines.flatMap((line, index) => {
    const root = roots.find((entry) => line.trim() === `${entry}/src/prisma`);
    const heading = headingAbove(lines, index);
    return root !== undefined &&
      (heading === undefined || initHeadings.has(heading))
      ? [{ root, index }]
      : [];
  });
  if (moved.length === 0) return;
  const movedLines = new Set(moved.map(({ index }) => index));
  tree.write(
    '.gitignore',
    lines.filter((_, index) => !movedLines.has(index)).join('\n'),
  );
  for (const { root } of moved) ignoreClient(tree, root);
}

/** The nearest comment above the line, in its own paragraph. */
function headingAbove(lines: string[], index: number): string | undefined {
  const above = lines
    .slice(0, index)
    .map((line) => line.trim())
    .findLast((line) => line === '' || isComment(line));
  return above === '' ? undefined : above;
}

/** Quotes the database name, and gives the next step for a file that the generator did not write. */
async function quoteDatabase(tree: Tree): Promise<string[]> {
  const compose = tree.read(composePath, 'utf-8');
  if (compose === null) return [];
  const { isValid, image, name } = databaseService(compose);
  if (!isValid) return [nextStep('is not one valid YAML document')];
  if (isScalar(name) && name.type !== 'PLAIN') return [];
  if (image !== generatedImage) {
    return [
      nextStep(`has no service "database" with the image ${generatedImage}`),
    ];
  }
  if (
    !isScalar(name) ||
    !name.range ||
    name.source === undefined ||
    name.source === '' ||
    // The same null as the empty value: Compose takes the name from the shell.
    name.source === '~'
  ) {
    return [
      nextStep(
        'has a service "database" with no plain POSTGRES_DB value in its environment map',
      ),
    ];
  }
  if (name.source.includes('$')) {
    return [nextStep(`takes POSTGRES_DB from the variable ${name.source}`)];
  }
  const [start, end] = name.range;
  const value = await quoted(tree, name.source);
  tree.write(
    composePath,
    `${compose.slice(0, start)}${value}${compose.slice(end)}`,
  );
  return [];
}

function databaseService(compose: string) {
  const document = parseDocument(compose);
  const service = ['services', 'database'];
  return {
    isValid: document.errors.length === 0,
    image: document.getIn([...service, 'image']),
    name: document.getIn([...service, 'environment', 'POSTGRES_DB'], true),
  };
}

/**
 * The database name as the generator writes it now, with the quotes that the
 * formatter of the repo gives it. formatFiles reads its files from the Tree, so
 * the file of the generator stands at its path until the caller writes the
 * edited one.
 */
async function quoted(tree: Tree, database: string): Promise<string> {
  tree.write(composePath, composeDevYml({ port: 5432, name: database }, ''));
  await formatFiles(tree);
  const compose = tree.read(composePath, 'utf-8') ?? '';
  const { name } = databaseService(compose);
  if (!isScalar(name) || !name.range) {
    throw new Error('composeDevYml of the prisma generator has no POSTGRES_DB');
  }
  return compose.slice(name.range[0], name.range[1]);
}

function nextStep(reason: string): string {
  return `group-prisma-clients-and-quote-database: ${composePath} ${reason}, so nothing changed there. The prisma generator now writes POSTGRES_DB in quotes, so YAML reads a name such as null as a string. Where the file has a database name without quotes, add them by hand (#5541).`;
}
