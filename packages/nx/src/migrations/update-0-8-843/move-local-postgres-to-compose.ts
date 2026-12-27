import { isDeepStrictEqual } from 'node:util';

import {
  type Tree,
  formatFiles,
  getProjects,
  joinPathFragments,
  offsetFromRoot,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import { type Document, isMap, parse, parseDocument } from 'yaml';

import {
  ComposeFileError,
  asRecord,
  composePath,
  readComposeRoot,
  readComposeServices,
} from '../../generators/compose.ts';
import {
  type LocalDatabase,
  envComment,
} from '../../generators/prisma/files.ts';
import {
  localDatabaseTargets,
  readAddress,
} from '../../generators/prisma/generator.ts';
import {
  type DbPackage,
  addDatabaseServices,
  connectService,
} from '../../generators/prisma/stack.ts';
import { backendsOf } from '../update-0-8-40/add-local-postgres.ts';
import { type ProjectManifest, projectRootsWith } from '../workspace.ts';
import {
  composeDevTargets,
  composeDevYml,
  envCommentBefore,
} from './written-before-stack-database.ts';

const name = 'move-local-postgres-to-compose';
export const composeDevPath = 'compose.dev.yml';

/** The second of the steps by hand, for a target that names compose.dev.yml. */
export const targetsByHand = `(2) In each target that names ${composeDevPath}, name ${composePath}, end the command of down with "down database", and give the env of up DATABASE_PORT with the port of its CONNECTION_STRING.`;

/** What a person does while the database is still in compose.dev.yml. */
export const stepsByHand = `serve runs a backend in a container, which cannot reach a Postgres on 127.0.0.1. By hand: (1) move the service database and its volume from ${composeDevPath} into ${composePath}, and give the service profiles: [database]. When ${composePath} already has a volume database, give the moved one another key. When one of the two files has a name, the volume has one, or its key is another one now, give the volume in ${composePath} the name that docker volume ls prints, so the data stays. ${targetsByHand} (3) Delete ${composeDevPath} when nothing else is in it. (4) Run npx nx g @zukhruf/nx:prisma <db package> --backend <backend> for each pair: it writes the rest`;

/**
 * #11645, ADR 0043 decisions 10 and 13: the Postgres of compose.dev.yml becomes
 * the service `database` of compose.yml, with the service `migrate` beside it,
 * and the service of each backend reaches it by name. The volume keeps its
 * name, so the data stays.
 */
export default async function moveLocalPostgresToCompose(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const text = tree.read(composeDevPath, 'utf-8');
  const roots = projectRootsWith(tree, 'prisma.config.ts');
  if (text === null || roots.length === 0) return { nextSteps: [] };
  const packages = localPackages(tree, roots);
  if (packages.length === 0) return { nextSteps: [] };
  const own = readDevDatabase(
    text,
    packages.map(({ packageName }) => packageName),
  );
  const manifests = movedManifests(tree);
  const stays = (why: string) => ({
    nextSteps: [`${name}: ${why}, so nothing changed. ${stepsByHand}`],
  });
  if (own === undefined)
    return stays(
      `${composeDevPath} is not as prisma wrote it, or another service of it needs the service database`,
    );
  if (manifests.blocked.length > 0)
    return stays(
      `${manifests.blocked.join(' and ')} ${manifests.blocked.length === 1 ? 'names' : 'name'} ${composeDevPath} in a way that prisma did not write`,
    );

  const before = [composePath, '.env.example', '.env'].map(
    (path) => [path, tree.read(path)] as const,
  );
  try {
    const { name: project, volumes } = readComposeRoot(tree);
    // The name of the project is in the name of the volume.
    if (project !== undefined)
      return stays(
        `${composePath} has a name of its own, so its volume would be a new and empty one`,
      );
    const volume = asRecord(asRecord(volumes)?.['database']) ?? {};
    if (Object.keys(volume).length > 0)
      return stays(
        `${composePath} has a volume database with keys of its own, so the Postgres would start on that one`,
      );
    if (readComposeServices(tree)['database'] !== undefined)
      return stays(`${composePath} already has a service database`);
    // The database of the file comes first: the server starts with it.
    const sorted = packages.toSorted(
      (a, b) =>
        Number(b.database.name === own.database.name) -
        Number(a.database.name === own.database.name),
    );
    for (const db of sorted) {
      const { port } = own.database;
      addDatabaseServices(tree, { ...db, database: { ...db.database, port } });
    }
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    for (const [path, content] of before) {
      if (content === null) tree.delete(path);
      else tree.write(path, content);
    }
    return stays(error.message.replace(/\.$/, ''));
  }

  for (const [path, content] of manifests.moved) tree.write(path, content);
  for (const root of roots) replaceEnvComment(tree, root);
  if (own.rest === undefined) tree.delete(composeDevPath);
  else tree.write(composeDevPath, own.rest);
  const steps = packages.flatMap((db) =>
    backendsOf(tree, db.packageName).flatMap(
      (backend) => connectService(tree, backend, db) ?? [],
    ),
  );
  if (own.rest === undefined) {
    const named = filesNaming(tree);
    if (named.length > 0)
      steps.push(
        `${composeDevPath} is gone, and ${named.join(', ')} still ${named.length === 1 ? 'names' : 'name'} it. The Postgres is the service database of ${composePath}`,
      );
  }
  await formatFiles(tree);
  return { nextSteps: steps.map((step) => `${name}: ${step}`) };
}

interface DevDatabase {
  database: LocalDatabase;
  /** The file without the service, or undefined when nothing else is in it. */
  rest: string | undefined;
}

/** The database of a file that still has the service and the comments of prisma, and in which nothing else needs it. */
function readDevDatabase(
  text: string,
  packageNames: string[],
): DevDatabase | undefined {
  const document = parseDocument(text);
  if (document.errors.length > 0) return undefined;
  const file = asRecord(document.toJS());
  const { name, services, volumes, ...rootKeys } = file ?? {};
  const { database: volume, ...otherVolumes } = asRecord(volumes) ?? {};
  const { database: service, ...others } = asRecord(services) ?? {};
  // Another name of the project or of the volume is another volume in Docker.
  if (name !== undefined || Object.keys(asRecord(volume) ?? {}).length > 0)
    return undefined;
  const { ports, environment } = asRecord(service) ?? {};
  const [entry = ''] = Array.isArray(ports) ? ports.map(String) : [];
  const port = /^127\.0\.0\.1:(\d+):5432$/.exec(entry)?.[1];
  const stored = asRecord(environment)?.['POSTGRES_DB'];
  if (port === undefined || typeof stored !== 'string') return undefined;
  const database = {
    port: Number(port),
    name: stored.replaceAll('$$', () => '$'),
  };
  const written = packageNames.map((each) => composeDevYml(database, each));
  const [first = ''] = written;
  if (!isDeepStrictEqual(service, readDatabase(parse(first)))) return undefined;
  const known = new Set(written.flatMap(comments));
  const hasOthers = Object.keys(others).length > 0;
  if (!hasOthers && Object.keys({ ...otherVolumes, ...rootKeys }).length > 0)
    return undefined;
  const rest = hasOthers ? withoutDatabase(document, known) : undefined;
  const isNeeded = /\bdatabase\b/.test(JSON.stringify(others));
  const kept = new Set(comments(rest ?? ''));
  const losesComment = comments(text).some(
    (line) => !known.has(line) && !kept.has(line),
  );
  return isNeeded || losesComment ? undefined : { database, rest };
}

function readDatabase(file: unknown): unknown {
  return asRecord(asRecord(file)?.['services'])?.['database'];
}

function withoutDatabase(document: Document, known: Set<string>): string {
  document.deleteIn(['services', 'database']);
  document.deleteIn(['volumes', 'database']);
  const volumes = document.get('volumes', true);
  if (isMap(volumes) && volumes.items.length === 0) document.delete('volumes');
  return document
    .toString({ lineWidth: 0 })
    .split('\n')
    .filter((line) => !known.has(line.trim()))
    .join('\n');
}

const comments = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('#'));

/** The db packages whose database is on the Postgres of this machine. */
export function localPackages(tree: Tree, roots: string[]): DbPackage[] {
  const projects = [...getProjects(tree).values()];
  return roots.flatMap((projectRoot) => {
    const { name: packageName } = readJson<ProjectManifest>(
      tree,
      joinPathFragments(projectRoot, 'package.json'),
    );
    const project = projects.find(({ root }) => root === projectRoot);
    const address = readAddress(tree, projectRoot, project?.targets);
    return packageName === undefined || !address?.isLocal
      ? []
      : [{ ...address, projectRoot, packageName }];
  });
}

/** The project files with the new commands of up and down, and those that name compose.dev.yml in another way. */
function movedManifests(tree: Tree): {
  moved: Map<string, string>;
  blocked: string[];
} {
  const roots = [...getProjects(tree).values()].map(({ root }) => root);
  const rewritten = [...new Set(['.', ...roots])].flatMap((root) =>
    ['package.json', 'project.json'].flatMap((file) => {
      const path = joinPathFragments(root, file);
      const text = tree.read(path, 'utf-8') ?? '';
      return text.includes(composeDevPath)
        ? [[path, withNewCommands(root, text)] as const]
        : [];
    }),
  );
  return {
    moved: new Map(rewritten),
    blocked: rewritten
      .filter(([, text]) => text.includes(composeDevPath))
      .map(([path]) => path),
  };
}

function withNewCommands(root: string, text: string): string {
  // The commands name no database.
  const none = { port: 0, name: '' };
  const before = composeDevTargets(offsetFromRoot(root), none);
  const after = localDatabaseTargets(offsetFromRoot(root), none);
  const [upBefore = ''] = before.up.options.commands;
  const [upAfter = ''] = after.up.options.commands;
  return text
    .replaceAll(JSON.stringify(upBefore), () => JSON.stringify(upAfter))
    .replaceAll(JSON.stringify(before.down.command), () =>
      JSON.stringify(after.down.command),
    );
}

function replaceEnvComment(tree: Tree, root: string): void {
  for (const file of ['.env.example', '.env']) {
    const path = joinPathFragments(root, file);
    const content = tree.read(path, 'utf-8') ?? '';
    const moved = content.replace(envCommentBefore, () => envComment);
    if (moved !== content) tree.write(path, moved);
  }
}

/** The files with commands or prose that still name compose.dev.yml. */
function filesNaming(tree: Tree): string[] {
  const files: string[] = [];
  visitNotIgnoredFiles(tree, '.', (path) => {
    if (
      /(?:\.(?:[cm]?[jt]sx?|json|ya?ml|md|sh)|Dockerfile[^/]*)$/.test(path) &&
      tree.read(path, 'utf-8')?.includes(composeDevPath) === true
    )
      files.push(path);
  });
  return files.toSorted();
}
