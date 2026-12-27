import { parseEnv } from 'node:util';

import {
  type Tree,
  formatFiles,
  joinPathFragments,
  offsetFromRoot,
  readJson,
} from '@nx/devkit';

import {
  type AppDirectory,
  appDirectory,
} from '../../generators/app-directory.ts';
import {
  ComposeFileError,
  asRecord,
  composePath,
  readComposeServices,
  replaceComposeValue,
} from '../../generators/compose.ts';
import { unique } from '../../generators/init/nx-json.ts';
import {
  localDatabaseTargets,
  parseAddress,
  withValues,
} from '../../generators/prisma/generator.ts';
import {
  type DbPackage,
  backendConnectionString,
  connectionStringInStack,
  migrateRequired,
  publishedPort,
} from '../../generators/prisma/stack.ts';
import { backendsOf } from '../update-0-8-40/add-local-postgres.ts';
import {
  composeDevPath,
  localPackages,
  stepsByHand,
  targetsByHand,
} from '../update-0-8-843/move-local-postgres-to-compose.ts';
import {
  isServedInStack,
  projectRootsWith,
  updateJsonIfChanged,
} from '../workspace.ts';

const name = 'complete-database-in-compose';

type Targets = Record<string, { options?: unknown } | undefined>;

interface TargetFile {
  targets?: Targets;
  nx?: { targets?: Targets };
}

/**
 * #11645, ADR 0043 decision 10: up publishes the port of its own URL, an
 * environment can give a backend another database and require its migrations,
 * and a backend in a container with no database service gets a next step.
 */
export default async function completeDatabaseInCompose(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const roots = projectRootsWith(tree, 'prisma.config.ts');
  const nextSteps = localPackages(tree, roots).flatMap((db) => {
    publishPort(tree, db);
    return [
      ...twoPorts(tree, db),
      ...backendsOf(tree, db.packageName).flatMap((backend) =>
        completeBackend(tree, backend, db),
      ),
    ];
  });
  await formatFiles(tree);
  return { nextSteps: unique(nextSteps).map((step) => `${name}: ${step}`) };
}

/** Adds the port to an up that starts the database as prisma wrote it. */
function publishPort(tree: Tree, { projectRoot, database }: DbPackage): void {
  const { up } = localDatabaseTargets(offsetFromRoot(projectRoot), database);
  const [start] = up.options.commands;
  const { DATABASE_PORT } = up.options.env;
  for (const file of ['package.json', 'project.json']) {
    const path = joinPathFragments(projectRoot, file);
    if (!tree.exists(path)) continue;
    updateJsonIfChanged(
      tree,
      path,
      readJson<TargetFile>(tree, path),
      ({ targets, nx }) => {
        const options = asOptions((targets ?? nx?.targets)?.['up']?.options);
        if (options?.env === undefined || !options.commands?.includes(start))
          return;
        options.env['DATABASE_PORT'] ??= DATABASE_PORT;
      },
    );
  }
}

function asOptions(
  options: unknown,
): { commands?: unknown[]; env?: Record<string, string> } | undefined {
  return typeof options === 'object' && options !== null ? options : undefined;
}

/** The step for a root .env that gives the service another port than up does. */
function twoPorts(
  tree: Tree,
  { projectRoot, database: { port } }: DbPackage,
): string[] {
  const ports = asRecord(readServices(tree)?.['database'])?.['ports'];
  const own = rootEnv(tree)['DATABASE_PORT'] ?? '';
  if (
    !Array.isArray(ports) ||
    !ports.includes(publishedPort) ||
    ['', String(port)].includes(own)
  )
    return [];
  return [
    `DATABASE_PORT is ${own} in the root .env, and the CONNECTION_STRING of ${projectRoot} names port ${port}, so up and serve publish the database on two ports, and each starts it again. By hand: set DATABASE_PORT=${port} in the root .env. To keep ${own}, name it in the root .env.example, in the env of the up target of each db package, and in the CONNECTION_STRING of the .env.example and .env of each db package and backend`,
  ];
}

const rootEnv = (tree: Tree) => parseEnv(tree.read('.env', 'utf-8') ?? '');

const ownPostgres =
  'To keep a Postgres that you run yourself, name host.docker.internal in the CONNECTION_STRING of the .env of each backend, which Docker Desktop resolves';

function completeBackend(
  tree: Tree,
  backend: string,
  { projectRoot, connectionString }: DbPackage,
): string[] {
  const app = appDirectory(backend);
  const services = readServices(tree);
  if (services === undefined) return [];
  if (
    services['database'] === undefined &&
    isServedInStack(tree, app) &&
    parseAddress(urlInContainer(tree, app, services))?.isLocal === true
  )
    return [
      tree.exists(composeDevPath)
        ? `${composeDevPath} is still there, and ${composePath} has no service database. ${stepsByHand}. ${ownPostgres}`
        : `serve runs ${backend} in a container, and its CONNECTION_STRING names this machine, which is the container there. ${composePath} has no service database. By hand: (1) run npx nx g @zukhruf/nx:prisma ${projectRoot} --backend ${backend}, which adds the service and connects the backend. ${targetsByHand} ${ownPostgres}`,
    ];
  replaceComposeValue(
    tree,
    [`${app.name}-build`, 'environment', 'CONNECTION_STRING'],
    connectionStringInStack(connectionString),
    backendConnectionString(app.name, connectionString),
  );
  replaceComposeValue(
    tree,
    [app.name, 'depends_on', 'migrate', 'required'],
    'false',
    migrateRequired,
  );
  return [];
}

/** The CONNECTION_STRING of the container: its service wins over the part that it extends, and both win over the .env of the app. */
function urlInContainer(
  tree: Tree,
  { projectRoot, name: service }: AppDirectory,
  services: Record<string, unknown>,
): string | undefined {
  const own = [service, `${service}-build`]
    .map((part) => environmentUrl(asRecord(services[part])?.['environment']))
    .find((url) => url !== undefined && url !== '');
  if (own !== undefined) return withValues(own, rootEnv(tree));
  // A clone with no .env gets the one of the example.
  const [env = ''] = ['.env', '.env.example'].flatMap(
    (file) => tree.read(joinPathFragments(projectRoot, file), 'utf-8') ?? [],
  );
  return parseEnv(env)['CONNECTION_STRING'];
}

/** The CONNECTION_STRING of an `environment`, which Compose takes as a map or as a list. */
function environmentUrl(environment: unknown): string | undefined {
  const key = 'CONNECTION_STRING';
  const value = Array.isArray(environment)
    ? environment
        .map(String)
        .find((entry) => entry.startsWith(`${key}=`))
        ?.slice(key.length + 1)
    : asRecord(environment)?.[key];
  return typeof value === 'string' ? value : undefined;
}

/** The services, or undefined for a file that is no YAML, which the migrations of 0.8.843 have named. */
function readServices(tree: Tree): Record<string, unknown> | undefined {
  try {
    return readComposeServices(tree);
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return undefined;
  }
}
