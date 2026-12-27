import type { Tree } from '@nx/devkit';

import { appDirectory } from '../app-directory.ts';
import {
  type ComposeService,
  addComposeService,
  addToComposeServices,
  composePath,
  readComposeServices,
} from '../compose.ts';
import { postgresImage } from '../dokploy/files.ts';
import {
  buildsApp,
  builtDockerfile,
  variablePrefix,
} from '../node-app/image/compose-service.ts';
import { addSwitches } from '../node-app/image/stack-switches.ts';
import { imageTagFor } from '../node-app/project/package-json.ts';
import type { LocalDatabase } from './files.ts';

const portVariable = 'DATABASE_PORT';

/** What the service publishes. A laptop sets the variable; without it Docker takes a free port. */
export const publishedPort = `127.0.0.1:\${${portVariable}:-0}:5432`;

/** Whether the root env files name the port of the server, also when no service is there. */
export function namesPort(switches: NodeJS.Dict<string>): boolean {
  return switches[portVariable] !== undefined;
}

/** Compose reads $$ as one $. */
const literal = (text: string) => text.replaceAll('$', () => '$$');

/** The Postgres of the workspace. `name` is the database that it starts with; `prisma migrate deploy` makes the one of another package. */
function databaseService(name: string): ComposeService {
  return {
    name: 'database',
    generator: 'prisma',
    volumes: ['database'],
    definition: {
      image: postgresImage,
      environment: {
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: '${POSTGRES_PASSWORD:-postgres}',
        POSTGRES_DB: literal(name),
      },
      ports: [publishedPort],
      volumes: ['database:/var/lib/postgresql'],
      healthcheck: {
        // Over TCP: the server that the image starts to make the database answers on the socket only.
        test: [
          'CMD',
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          literal(name),
        ],
        interval: '2s',
        timeout: '5s',
        retries: 15,
      },
      restart: 'unless-stopped',
    },
  };
}

/** The one-shot migrations, from the image of Dockerfile.migration. Its parts are those of the service of an app. */
function migrateService(
  { projectRoot, packageName }: DbPackage,
  connectionString: string,
): ComposeService {
  const image = `\${MIGRATE_IMAGE:-${imageTagFor(packageName)}-migrate}`;
  return {
    name: 'migrate',
    generator: 'prisma',
    definition: {
      extends: { service: 'migrate-build${MIGRATE_IMAGE:+-off}' },
      image,
      depends_on: {
        database: { condition: 'service_healthy', required: false },
      },
    },
    parts: {
      'migrate-build': {
        comment:
          'Part of migrate while MIGRATE_IMAGE is empty. It never starts by itself: put its profile in no .env.',
        definition: {
          build: {
            context: '.',
            dockerfile: `${projectRoot}/Dockerfile.migration`,
          },
          environment: { CONNECTION_STRING: connectionString },
        },
      },
      'migrate-build-off': {
        comment:
          'Part of migrate while MIGRATE_IMAGE names an image: with no build, up --build pulls it. The environment gives CONNECTION_STRING.',
        definition: { image, environment: ['CONNECTION_STRING'] },
      },
    },
  };
}

export interface DbPackage {
  projectRoot: string;
  packageName: string;
  database: LocalDatabase;
  /** The URL that a process of this machine uses. */
  connectionString: string;
}

/** The URL of the same database for a container, which reaches the server by the name of its service. */
export function connectionStringInStack(connectionString: string): string {
  const url = new URL(connectionString);
  url.hostname = 'database';
  url.port = '5432';
  return literal(url.href);
}

/** The URL that a laptop gives a backend, unless the environment names another database, as a test on a shared server does. */
export function backendConnectionString(
  service: string,
  connectionString: string,
): string {
  return `\${${variablePrefix(service)}_CONNECTION_STRING:-${connectionStringInStack(connectionString)}}`;
}

/** Compose refuses a required dependency whose profile is off, so only an environment that runs migrate sets it. */
export const migrateRequired = '${MIGRATE_REQUIRED:-false}';

/** Adds the services of a db package and the switches of a laptop. Returns the Dockerfile that another db package has in the service migrate. */
export function addDatabaseServices(
  tree: Tree,
  db: DbPackage,
): string | undefined {
  addComposeService(tree, databaseService(db.database.name));
  addSwitches(tree, 'database', `${portVariable}=${db.database.port}\n`);
  if (!tree.exists(`${db.projectRoot}/Dockerfile.migration`)) return undefined;
  addComposeService(
    tree,
    migrateService(db, connectionStringInStack(db.connectionString)),
  );
  const built = migrateDockerfile(tree);
  return built === `${db.projectRoot}/Dockerfile.migration` ? undefined : built;
}

function migrateDockerfile(tree: Tree): string | undefined {
  return builtDockerfile(readComposeServices(tree), 'migrate');
}

/**
 * Lets the service of a backend reach the database by its name, and wait for
 * it. Returns what to do by hand when compose.yml has no place for it.
 *
 * The URL is in the part that a laptop builds: the container reads the app's
 * .env, whose URL is for this machine, and `environment` wins over it. An image
 * has no such part, so production keeps the URL of its env file.
 */
export function connectService(
  tree: Tree,
  backendRoot: string,
  db: Pick<DbPackage, 'projectRoot' | 'connectionString'>,
): string | undefined {
  const app = appDirectory(backendRoot);
  const isMigrated =
    migrateDockerfile(tree) === `${db.projectRoot}/Dockerfile.migration`;
  const additions = {
    [app.name]: {
      depends_on: {
        database: { condition: 'service_healthy', required: false },
        ...(isMigrated
          ? {
              migrate: {
                condition: 'service_completed_successfully',
                required: migrateRequired,
              },
            }
          : {}),
      },
    },
    [`${app.name}-build`]: {
      environment: {
        CONNECTION_STRING: backendConnectionString(
          app.name,
          db.connectionString,
        ),
      },
    },
  };
  if (buildsApp(tree, app) && addToComposeServices(tree, additions)) {
    return undefined;
  }
  return `${composePath} has no service ${app.name} as node-app writes it for ${backendRoot}, so a container of ${backendRoot} does not reach the database of ${db.projectRoot}: there, 127.0.0.1 is the container. By hand: give the service these keys: ${JSON.stringify(additions)}`;
}
