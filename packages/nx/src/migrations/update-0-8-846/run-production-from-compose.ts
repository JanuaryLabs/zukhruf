import { isDeepStrictEqual } from 'node:util';

import { type Tree, formatFiles } from '@nx/devkit';

import { appDirectory, projectNameOf } from '../../generators/app-directory.ts';
import {
  ComposeFileError,
  asRecord,
  composeEntries,
  composePath,
  moveComposeService,
  readComposeServices,
  replaceComposeValue,
} from '../../generators/compose.ts';
import {
  builtDockerfile,
  isWrittenService,
  logging,
  pulledKeys,
  pulledPart,
  variablePrefix,
} from '../../generators/node-app/image/compose-service.ts';
import { imageTagFor } from '../../generators/node-app/project/package-json.ts';
import {
  type DbPackage,
  backendConnectionString,
  connectionStringInStack,
  migrateConnectionString,
} from '../../generators/prisma/stack.ts';
import { backendsOf } from '../update-0-8-40/add-local-postgres.ts';
import { localPackages } from '../update-0-8-843/move-local-postgres-to-compose.ts';
import { nodeAppRoots, projectRootsWith } from '../workspace.ts';
import {
  appImagesBefore,
  databaseBefore,
  environmentCommentBefore,
  pulledMigrateBefore,
} from './written-before-production.ts';

const name = 'run-production-from-compose';

type Keys = Record<string, unknown>;

/** What a person must know of a service that the migration looked at. */
interface Outcome {
  /** The new keys of each service that stays as a person changed it. */
  kept?: Record<string, Keys>;
  /** The part of an image that gets a URL, with the start of its variables. */
  redirected?: { part: string; variable: string };
  step?: string;
}

/**
 * #11645, ADR 0043 decision 11: production runs compose.yml, so its services
 * get the keys that infra/compose.dokploy.yml had, and each database URL takes
 * the password of the environment.
 */
export default async function runProductionFromCompose(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  if (!tree.exists(composePath)) return { nextSteps: [] };
  const services = readServices(tree);
  if (services === undefined) return { nextSteps: [] };
  const packages = localPackages(
    tree,
    projectRootsWith(tree, 'prisma.config.ts'),
  );
  const outcomes = [
    ...(packages.length === 0 ? [] : [moveDatabase(tree, services)]),
    moveMigrate(tree, services, packages),
    ...nodeAppRoots(tree).map((root) =>
      moveApp(tree, services, root, packages),
    ),
  ];
  await formatFiles(tree);

  const nextSteps = [
    ...keptStep(
      Object.fromEntries(
        outcomes.flatMap(({ kept = {} }) => Object.entries(kept)),
      ),
    ),
    ...outcomes.flatMap(({ step }) => step ?? []),
    ...redirectedStep(outcomes.flatMap(({ redirected }) => redirected ?? [])),
  ];
  return { nextSteps: nextSteps.map((step) => `${name}: ${step}`) };
}

function keptStep(kept: Record<string, Keys>): string[] {
  const names = Object.keys(kept);
  if (names.length === 0) return [];
  return [
    `${names.join(', ')} in ${composePath} ${names.length === 1 ? 'is' : 'are'} not as the generators wrote ${names.length === 1 ? 'it' : 'them'}, so nothing changed there. Production runs ${composePath} and needs these keys. By hand: add them, and keep the keys that are your own: ${JSON.stringify(kept)}`,
  ];
}

function redirectedStep(parts: NonNullable<Outcome['redirected']>[]): string[] {
  if (parts.length === 0) return [];
  const list = (text: (part: (typeof parts)[number]) => string) =>
    parts.map(text).join(' and ');
  return [
    `With the new CONNECTION_STRING of ${list(({ part }) => part)} in ${composePath}, which wins over the env file, an environment that gives CONNECTION_STRING to ${list(({ variable }) => `${variable}_IMAGE`)} must set ${list(({ variable }) => `${variable}_CONNECTION_STRING`)} instead, or its containers use the service database.`,
  ];
}

function moveDatabase(tree: Tree, services: Keys): Outcome {
  const own = asRecord(services['database']);
  if (own === undefined) return {};
  const { POSTGRES_DB } = asRecord(own['environment']) ?? {};
  return addKeys(tree, 'database', databaseBefore(String(POSTGRES_DB)), {
    logging,
  });
}

function moveMigrate(
  tree: Tree,
  services: Keys,
  packages: DbPackage[],
): Outcome {
  const built = builtDockerfile(services, 'migrate');
  const db = packages.find(
    ({ projectRoot }) => built === `${projectRoot}/Dockerfile.migration`,
  );
  if (db === undefined) return {};
  const url = migrateConnectionString(db.connectionString);
  const outcome = moveParts(tree, {
    service: 'migrate',
    before: pulledMigrateBefore(imageTagFor(db.packageName)),
    added: { pull_policy: 'always', logging },
    url: { before: connectionStringInStack(db.connectionString), after: url },
  });
  if (readUrl(tree, 'migrate-build-off') === url) shortenComment(tree);
  return outcome;
}

function moveApp(
  tree: Tree,
  services: Keys,
  root: string,
  packages: DbPackage[],
): Outcome {
  const app = appDirectory(root);
  if (!isWrittenService(tree, app))
    return {
      step: `${composePath} has no service ${app.name} as node-app writes it for ${root}, so production cannot run ${root} from it: give the service that builds ${root}/Dockerfile the name ${app.name} again, or give a service ${app.name} of your own another name and run @zukhruf/nx:node-app ${root}.`,
    };
  const variable = variablePrefix(app.name);
  const part = pulledPart(app.name);
  const [watched, plain] = appImagesBefore(
    variable,
    imageTagFor(projectNameOf(tree, root)),
  );
  const { image } = asRecord(services[part] ?? services[app.name]) ?? {};
  const before = { image: image === plain ? plain : watched };

  const { depends_on } = asRecord(services[app.name]) ?? {};
  const db =
    asRecord(depends_on)?.['database'] === undefined
      ? undefined
      : packages.find(({ packageName }) =>
          backendsOf(tree, packageName).includes(root),
        );
  if (db === undefined) return addKeys(tree, part, before, pulledKeys);
  return moveParts(tree, {
    service: app.name,
    before,
    added: pulledKeys,
    url: {
      before: `\${${variable}_CONNECTION_STRING:-${connectionStringInStack(db.connectionString)}}`,
      after: backendConnectionString(app.name, db.connectionString),
    },
  });
}

/** Moves the two parts of a service that has a database: a URL that a person gave the one is never replaced by another in the other. */
function moveParts(
  tree: Tree,
  {
    service,
    before,
    added,
    url,
  }: {
    service: string;
    before: Keys;
    added: Keys;
    url: { before: string; after: string };
  },
): Outcome {
  const base = `${service}-build`;
  const part = pulledPart(service);
  const variable = variablePrefix(service);
  replaceComposeValue(
    tree,
    [base, 'environment', 'CONNECTION_STRING'],
    url.before,
    url.after,
  );
  const own = readUrl(tree, base);
  const pulled = readUrl(tree, part);
  if (own === url.after) {
    const environment = { CONNECTION_STRING: url.after };
    return {
      ...addKeys(tree, part, before, { ...added, environment }),
      ...(pulled === url.after ? {} : { redirected: { part, variable } }),
    };
  }
  return {
    ...addKeys(tree, part, before, added),
    ...(own !== undefined && own === pulled
      ? {}
      : {
          step: `The CONNECTION_STRING of ${base} in ${composePath} is not as prisma wrote it, or has an anchor, so it stays, and ${part}, which runs ${variable}_IMAGE, gets no URL: give both parts the same CONNECTION_STRING, your own or ${url.after}.`,
        }),
  };
}

function readUrl(tree: Tree, service: string): unknown {
  const { environment } = asRecord(readComposeServices(tree)[service]) ?? {};
  return asRecord(environment)?.['CONNECTION_STRING'];
}

/** Adds the keys to a service that is still as it was written, and gives them back for one that is not, or the whole service for one that is gone. */
function addKeys(
  tree: Tree,
  service: string,
  before: Keys,
  added: Keys,
): Outcome {
  const own = readComposeServices(tree)[service];
  const definition = { ...before, ...added };
  if (own === undefined)
    return { kept: composeEntries(service, { definition }) };
  if (
    holds(own, added) ||
    moveComposeService(
      tree,
      { name: service, definition },
      { definition: before },
    )
  )
    return {};
  return { kept: { [service]: added } };
}

/** Whether `own` has each key of `wanted`, whatever else it has. */
function holds(own: unknown, wanted: unknown): boolean {
  const keys = asRecord(wanted);
  if (keys === undefined) return isDeepStrictEqual(own, wanted);
  const values = asRecord(own);
  return (
    values !== undefined &&
    Object.entries(keys).every(([key, value]) => holds(values[key], value))
  );
}

function shortenComment(tree: Tree): void {
  const text = tree.read(composePath, 'utf-8') ?? '';
  const moved = text.replace(environmentCommentBefore, 'up --build pulls it.');
  if (moved !== text) tree.write(composePath, moved);
}

/** The services, or undefined for a file that is no YAML, which the migrations of 0.8.843 have named. */
function readServices(tree: Tree): Keys | undefined {
  try {
    return readComposeServices(tree);
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return undefined;
  }
}
