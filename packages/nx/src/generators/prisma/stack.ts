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
  logging,
  pulledPart,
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
      logging,
    },
  };
}

/** The one-shot migrations, from the image of Dockerfile.migration. Its parts are those of the service of an app. */
function migrateService({
  projectRoot,
  packageName,
  connectionString,
}: DbPackage): ComposeService {
  const environment = {
    CONNECTION_STRING: migrateConnectionString(connectionString),
  };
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
          environment,
        },
      },
      'migrate-build-off': {
        comment:
          'Part of migrate while MIGRATE_IMAGE names an image: with no build, up --build pulls it.',
        definition: { image, environment, pull_policy: 'always', logging },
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

/** The URL that prisma wrote into the stack up to 0.8.844, with the password in it: the migrations look for it. */
export function connectionStringInStack(connectionString: string): string {
  const url = new URL(connectionString);
  url.hostname = 'database';
  url.port = '5432';
  return literal(url.href);
}

/**
 * The URL of a container, with the password that the service `database` gets.
 * An environment can name another database by the variable, as a test on a
 * shared server does. A user or a password that the URL leaves out is the one
 * of the service.
 */
function urlInStack(variable: string, connectionString: string): string {
  const { protocol, username, password, pathname, search } = new URL(
    connectionString,
  );
  const user = literal(username || 'postgres');
  const secret = `\${POSTGRES_PASSWORD:-${literal(password || 'postgres')}}`;
  return `\${${variable}_CONNECTION_STRING:-${protocol}//${user}:${secret}@database:5432${literal(pathname + search)}}`;
}

/** The URL that the stack gives a backend. */
export function backendConnectionString(
  service: string,
  connectionString: string,
): string {
  return urlInStack(variablePrefix(service), connectionString);
}

/** The URL that the stack gives the migrations. */
export function migrateConnectionString(connectionString: string): string {
  return urlInStack('MIGRATE', connectionString);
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
  addComposeService(tree, migrateService(db));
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
 * Both parts have the URL, because `environment` wins over the env file: the
 * .env of a laptop names this machine, and the one that Dokploy writes names a
 * host that the stack does not have.
 */
export function connectService(
  tree: Tree,
  backendRoot: string,
  db: Pick<DbPackage, 'projectRoot' | 'connectionString'>,
): string | undefined {
  const app = appDirectory(backendRoot);
  const isMigrated =
    migrateDockerfile(tree) === `${db.projectRoot}/Dockerfile.migration`;
  const environment = {
    CONNECTION_STRING: backendConnectionString(app.name, db.connectionString),
  };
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
    [`${app.name}-build`]: { environment },
    [pulledPart(app.name)]: { environment },
  };
  if (buildsApp(tree, app) && addToComposeServices(tree, additions)) {
    return undefined;
  }
  return `${composePath} has no service ${app.name} as node-app writes it for ${backendRoot}, so a container of ${backendRoot} does not reach the database of ${db.projectRoot}: there, 127.0.0.1 is the container. By hand: give the service these keys: ${JSON.stringify(additions)}`;
}
