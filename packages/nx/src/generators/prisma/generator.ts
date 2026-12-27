import { posix } from 'node:path';
import { parseEnv } from 'node:util';

import {
  type GeneratorCallback,
  type NxJsonConfiguration,
  type ProjectConfiguration,
  type TargetConfiguration,
  type Tree,
  formatFiles,
  getProjects,
  installPackagesTask,
  logger,
  readJson,
  runTasksInSerial,
  updateJson,
  writeJson,
} from '@nx/devkit';

import { addMissingKeys } from '../add-keys.ts';
import { addLines } from '../add-lines.ts';
import { appDirectory } from '../app-directory.ts';
import { asRecord, composePath, readComposeServices } from '../compose.ts';
import { addEnvEntry } from '../env-file.ts';
import { scriptsTsconfig } from '../init/files.ts';
import initGenerator from '../init/generator.ts';
import {
  type TargetOptions,
  placePlugin,
  unique,
  updateTargetDefault,
} from '../init/nx-json.ts';
import { insertAt } from '../insert-at.ts';
import { dockerignore } from '../node-app/image/dockerignore.ts';
import { laptopSwitches } from '../node-app/image/stack-switches.ts';
import { nodeAppDirectory } from '../node-app/node-app.ts';
import { serverBuildOf } from '../node-app/server-build/server-builds.ts';
import { envSchemaMarker } from '../node-app/source/env.ts';
import {
  harnessEnvMarker,
  harnessServerMarker,
} from '../node-app/source/harness.ts';
import { startupTs } from '../node-app/source/startup.ts';
import {
  rootDependencyNames,
  settleRootDependencies,
} from '../root-dependencies.ts';
import { appPackageVersions as versions, zukhrufVersion } from '../versions.ts';
import { workspaceScope } from '../workspace-scope.ts';
import {
  type LocalDatabase,
  databaseTestTs,
  dbScripts,
  envExample,
  eslintConfig,
  harnessConnectionTs,
  harnessDatabaseTs,
  indexTs,
  localConnectionString,
  migrationDockerfile,
  migrationLockToml,
  prismaConfigTs,
  schemaPrisma,
  startupClientTs,
  testingTs,
} from './files.ts';
import {
  addDatabaseServices,
  connectService,
  namesPort,
  publishedPort,
} from './stack.ts';

export interface PrismaOptions {
  /** The project root of the db package, for example `packages/db`. */
  directory: string;
  /** The project root of a node-app that connects to the database before it serves, for example `apps/backend`. */
  backend?: string;
  /** The port of this machine that the service database of compose.yml publishes: DATABASE_PORT in the root .env.example and .env. Two repos whose stacks run at once need two ports. The db packages of one repo share the server, so a new package gets the port of the service that is there, and 5432 when there is none. A package that is there keeps its port. */
  port?: number;
  /** The database of the package on the local Postgres. A new package gets the workspace scope when it is unset, so a second db package needs a name of its own. A package that is there keeps its database. */
  database?: string;
}

interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  nx?: {
    projectType?: string;
    tags?: string[];
    targets?: Record<string, { dependsOn?: unknown[] }>;
  };
}

const packageDependencies = {
  '@prisma/adapter-pg': versions['@prisma/adapter-pg'],
  '@prisma/client': versions['@prisma/client'],
  pg: versions.pg,
  // importHelpers of the base: the emitted JavaScript imports tslib.
  tslib: versions.tslib,
};

const exportOf = (entry: string) => ({
  development: `./src/${entry}.ts`,
  types: `./dist/${entry}.d.ts`,
  import: `./dist/${entry}.js`,
  default: `./dist/${entry}.js`,
});

/** Postgres cuts an identifier to 63 bytes, so two longer names can be one database. */
const databaseName = /^[a-z][a-z0-9_-]{0,62}$/;

const clientHeading = '# The Prisma clients that the generate targets write';

/** The hosts of the local Postgres. A URL on another host names another server. */
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The host addresses of a ports entry that answer on 127.0.0.1, the host of the generated URL. */
const publishedHosts = new Set(['0.0.0.0', '127.0.0.1']);

/** A database on the Postgres of this machine, which compose.yml runs. */
interface LocalAddress {
  isLocal: true;
  database: LocalDatabase;
  connectionString: string;
}

/** A database on another host, so compose.yml says nothing about it. */
interface RemoteAddress {
  isLocal: false;
  port: number;
  name: string;
  connectionString: string;
}

/** The database of a db package. The connection string is the one value, and the others are read from it. */
type DatabaseAddress = LocalAddress | RemoteAddress;

/**
 * A Postgres db package on Prisma 7 and @prisma/adapter-pg: the schema, the
 * config, the migrations folder, a client module, a test helper that applies
 * the migrations, and an image that runs `prisma migrate deploy`. The targets
 * come from @zukhruf/nx/prisma. The Postgres and the migration image are
 * services of compose.yml. With `backend`, the node-app connects to the
 * database before it serves. It runs `init` first. A second run keeps the
 * files of the package, and a backend gets the connection string that the
 * package has.
 */
export default async function prismaGenerator(
  tree: Tree,
  options: PrismaOptions,
): Promise<GeneratorCallback> {
  const scope = workspaceScope(tree);
  const { projectRoot, name, rootOffset } = appDirectory(options.directory);
  const packageName = `@${scope}/${name}`;
  if (options.database !== undefined && !databaseName.test(options.database)) {
    throw new Error(
      `The database ${JSON.stringify(options.database)} is not a lowercase name that starts with a letter and has at most 63 letters, digits, "_" and "-". Give another --database.`,
    );
  }
  const packageJsonPath = `${projectRoot}/package.json`;
  const isNew = !tree.exists(packageJsonPath);
  if (!isNew) {
    const existing = readJson<PackageJson>(tree, packageJsonPath);
    if (existing.name !== packageName) {
      throw new Error(
        existing.name === undefined
          ? `${packageJsonPath} already exists and has no name.`
          : `${projectRoot} already belongs to ${existing.name}.`,
      );
    }
  }
  // Its files stay: a run that writes a new package would replace them.
  if (isNew && tree.exists(`${projectRoot}/prisma.config.ts`)) {
    throw new Error(
      `${projectRoot} has a prisma.config.ts and no package.json, so a new db package would replace its files. Give it a package.json with the name ${packageName}, or run the generator with another directory.`,
    );
  }
  const created = isNew
    ? newDatabase(tree, projectRoot, {
        name: options.database ?? scope,
        port: options.port,
      })
    : undefined;
  const address = created ?? ownAddress(tree, projectRoot);
  const known = () => address ?? stopWithNoAddress(projectRoot);
  const kept = () => {
    const found = known();
    return found.isLocal ? found.database : found;
  };
  if (options.database !== undefined && options.database !== kept().name) {
    logger.warn(
      keptValueMessage(
        projectRoot,
        `database ${kept().name}`,
        options.database,
      ),
    );
  }
  if (options.port !== undefined && options.port !== kept().port) {
    const { port } = kept();
    logger.warn(
      known().isLocal
        ? `${projectRoot} keeps its port ${port}, because a second run changes no value that is there. For ${options.port}, ${composePath}, which runs the one server of every db package, must publish ${options.port}: DATABASE_PORT in the root .env.example and .env. CONNECTION_STRING must name it in .env.example, .env and the up target of each db package, and in .env.example and .env of each backend that uses one.`
        : keptValueMessage(projectRoot, `port ${port}`, options.port),
    );
  }
  const backend =
    options.backend === undefined
      ? undefined
      : {
          root: nodeAppDirectory(tree, options.backend).projectRoot,
          connectionString: known().connectionString,
        };

  // After the checks, so a run that stops has written nothing.
  const initTask = await initGenerator(tree);
  const before = rootDependencyNames(tree);
  if (created !== undefined) {
    writePackage(tree, {
      projectRoot,
      rootOffset,
      packageName,
      database: created.database,
    });
  }
  if (address?.isLocal) {
    const migrated = addDatabaseServices(tree, {
      ...address,
      projectRoot,
      packageName,
    });
    if (migrated !== undefined) {
      logger.info(
        `The service migrate of ${composePath} is there and builds ${migrated}, so ${projectRoot} gets none. A stack that runs the migrations of ${projectRoot} needs a service of another name for ${projectRoot}/Dockerfile.migration.`,
      );
    }
  } else if (readComposeServices(tree)['database'] === undefined) {
    logger.warn(missingServiceMessage(projectRoot, address));
  }
  addWorkspace(tree, projectRoot);
  ignoreClient(tree, projectRoot);
  addLines(tree, '.prettierignore', `${projectRoot}/src/prisma\n`);
  if (!tree.exists('.dockerignore')) {
    tree.write('.dockerignore', dockerignore);
  }
  mergePrismaNxJson(tree);
  if (backend !== undefined) {
    wireBackend(tree, backend.root, packageName, backend.connectionString);
    const byHand = address?.isLocal
      ? connectService(tree, backend.root, {
          projectRoot,
          connectionString: address.connectionString,
        })
      : undefined;
    if (byHand !== undefined) logger.warn(byHand);
  }

  settleRootDependencies(tree, before, {
    // The tests of a db package and of its backend take a database from it.
    devDependencies: { '@zukhruf/testing': zukhrufVersion },
    // @prisma/engines downloads the schema engine that migrate deploy runs.
    // The preinstall of prisma only checks the Node version. @zukhruf/testing
    // brings ssh2, whose native crypto binding and cpu-features are optional:
    // ssh2 falls back to JavaScript, as in zukhruf, factory and text2sql.
    allowScripts: {
      '@prisma/engines': true,
      prisma: false,
      ssh2: false,
      'cpu-features': false,
    },
  });

  await formatFiles(tree);
  return runTasksInSerial(initTask, () => installPackagesTask(tree));
}

/**
 * The targets of the Postgres of compose.yml. up starts it, waits for its
 * healthcheck and applies the migrations; its env names the local database, so
 * a CONNECTION_STRING in the shell never gets them, and Compose publishes the
 * port of that URL. down stops it, with the
 * services that need it, and keeps the volume. `rootOffset` leads from the db
 * package to the workspace root.
 */
export function localDatabaseTargets(
  rootOffset: string,
  database: LocalDatabase,
) {
  const compose = `docker compose --file ${rootOffset}${composePath}`;
  return {
    up: {
      executor: 'nx:run-commands',
      options: {
        commands: [
          `${compose} up --detach --wait database`,
          'prisma migrate deploy',
        ],
        parallel: false,
        cwd: '{projectRoot}',
        env: {
          NODE_ENV: 'production',
          CONNECTION_STRING: localConnectionString(database),
          // The shell wins over the root .env, which Git ignores.
          DATABASE_PORT: String(database.port),
        },
      },
    },
    down: {
      command: `${compose} down database`,
      options: { cwd: '{projectRoot}' },
    },
  };
}

/** A Postgres URL that names a database, as an address. Any other value is none. */
export function parseAddress(
  connectionString: string | undefined,
): DatabaseAddress | undefined {
  if (connectionString === undefined) return undefined;
  const url = URL.parse(connectionString);
  if (url === null || !/^postgres(?:ql)?:$/.test(url.protocol)) {
    return undefined;
  }
  let name: string;
  try {
    name = decodeURIComponent(url.pathname.slice(1));
  } catch {
    // Its one error, a URIError: an escape such as %zz is no character.
    return undefined;
  }
  if (name === '') return undefined;
  // A person can leave out the port of Postgres.
  const port = url.port === '' ? 5432 : Number(url.port);
  return loopbackHosts.has(url.hostname)
    ? { isLocal: true, database: { port, name }, connectionString }
    : { isLocal: false, port, name, connectionString };
}

type Targets = ProjectConfiguration['targets'];

/**
 * The database of a db package: the one that its `up` target migrates, or the
 * one of its .env.example when a person replaced `up`. The targets are the ones
 * that Nx gives, because a person can move them to project.json. A backend gets
 * the connection string in its env files, where Nx expands a `$`: the text of
 * `up` has none left, and the text of .env.example is written for such a file.
 */
export function readAddress(
  tree: Tree,
  root: string,
  targets: Targets,
): DatabaseAddress | undefined {
  const up: TargetConfiguration<TargetOptions> | undefined = targets?.['up'];
  const example = tree.read(`${root}/.env.example`, 'utf-8') ?? '';
  return (
    parseAddress(
      up?.options?.env?.['CONNECTION_STRING']?.replaceAll('$', '%24'),
    ) ?? parseAddress(parseEnv(example)['CONNECTION_STRING'])
  );
}

function ownAddress(
  tree: Tree,
  projectRoot: string,
): DatabaseAddress | undefined {
  const project = getProjects(tree)
    .values()
    .find(({ root }) => root === projectRoot);
  return readAddress(tree, projectRoot, project?.targets);
}

function stopWithNoAddress(projectRoot: string): never {
  throw new Error(
    `Neither the up target of ${projectRoot} nor ${projectRoot}/.env.example has a CONNECTION_STRING that is a Postgres URL with a database name, so the database of ${projectRoot} is not known. Put CONNECTION_STRING=postgresql://<user>:<password>@<host>:<port>/<database> into ${projectRoot}/.env.example.`,
  );
}

function keptValueMessage(
  projectRoot: string,
  value: string,
  asked: string | number,
): string {
  return `${projectRoot} keeps its ${value}, because a second run changes no value that is there. For ${asked}, change CONNECTION_STRING in .env.example, .env and the up target, and in .env.example and .env of each backend that uses the package.`;
}

function missingServiceMessage(
  projectRoot: string,
  address: DatabaseAddress | undefined,
): string {
  const reason =
    address === undefined
      ? `neither the up target of ${projectRoot} nor ${projectRoot}/.env.example has a CONNECTION_STRING that is a Postgres URL with a database name`
      : `the CONNECTION_STRING of ${projectRoot} names a Postgres on another host`;
  return `${composePath} has no service database, and this run does not add it, because ${reason}. To get the service, put CONNECTION_STRING=postgresql://postgres:postgres@127.0.0.1:<port>/<database> into the up target of ${projectRoot}, or into ${projectRoot}/.env.example when up has none, and run the generator again.`;
}

/** The database of a new package, on the one server of the workspace. */
function newDatabase(
  tree: Tree,
  projectRoot: string,
  option: { name: string; port: number | undefined },
): LocalAddress {
  const server = serverPort(tree);
  if (
    server !== undefined &&
    option.port !== undefined &&
    option.port !== server
  ) {
    throw new Error(
      `${composePath} runs the Postgres of the workspace on port ${server}, and --port is ${option.port}. The workspace has one server, which every db package uses. Leave out --port to use port ${server}.`,
    );
  }
  stopOnSharedDatabase(tree, projectRoot, option.name);
  const database = {
    port: server ?? option.port ?? 5432,
    name: option.name,
  };
  return {
    isLocal: true,
    database,
    connectionString: localConnectionString(database),
  };
}

/** The port of this machine that the service `database` of compose.yml publishes, or undefined when nothing names one. */
function serverPort(tree: Tree): number | undefined {
  const switches = laptopSwitches(tree);
  const { database } = readComposeServices(tree);
  if (database === undefined && !namesPort(switches)) return undefined;
  const ports =
    database === undefined ? [publishedPort] : asRecord(database)?.['ports'];
  const entries: unknown[] = Array.isArray(ports) ? ports : [];
  if (entries.length === 0) {
    throw new Error(
      `The service "database" of ${composePath} has no ports entry such as '127.0.0.1:5432:5432', so the port of the local Postgres is not known. Give it that entry, with the port that Postgres gets on this machine.`,
    );
  }
  // An entry on another address, such as [::1], says nothing about 127.0.0.1.
  const [published, ...others] = new Set(
    entries.flatMap((entry) => {
      const [, host, port] =
        /^(?:(.*):)?([^:]*):5432(?:\/tcp)?$/.exec(
          withValues(shortSyntax(entry), switches),
        ) ?? [];
      return port !== undefined &&
        (host === undefined || publishedHosts.has(host))
        ? [port]
        : [];
    }),
  );
  if (
    published === undefined ||
    others.length > 0 ||
    !/^[1-9]\d*$/.test(published)
  ) {
    throw new Error(
      `The service "database" of ${composePath} has the ports ${entries.map((entry) => JSON.stringify(entry)).join(', ')}, which give port 5432 of the container no single fixed port on 127.0.0.1, so the port of the local Postgres is not known. Give it one entry for 5432, such as '127.0.0.1:5432:5432', with the port that Postgres gets on this machine. A variable of the entry needs its value in the root .env.example.`,
    );
  }
  return Number(published);
}

/** The text with its variables filled in, as Compose does it. */
export function withValues(
  text: string,
  switches: NodeJS.Dict<string>,
): string {
  return text.replaceAll(
    /\$\{(\w+)(?::?-([^}]*))?\}/g,
    (_, name: string, fallback: string | undefined) => {
      const { [name]: value = '' } = switches;
      return value === '' ? (fallback ?? '') : value;
    },
  );
}

/** A ports entry as `[host_ip:]published:target[/protocol]`. Compose takes that text, or a map of its parts. */
function shortSyntax(entry: unknown): string {
  if (typeof entry !== 'object' || entry === null) return String(entry);
  const { host_ip, published, target, protocol } = {
    // The defaults of Compose: every address, a random host port, and tcp.
    host_ip: '0.0.0.0',
    published: '',
    target: '',
    protocol: 'tcp',
    ...entry,
  };
  return `${host_ip}:${published}:${target}/${protocol}`;
}

/** Any db package of the workspace: the prisma generator writes both signs, and a person can move or drop the target. */
function isDbPackage(tree: Tree, root: string, targets: Targets): boolean {
  return (
    targets?.['up'] !== undefined || tree.exists(`${root}/prisma.config.ts`)
  );
}

/** The `up` of a second package on one database would apply its migrations to the tables of the first (#5541). */
function stopOnSharedDatabase(
  tree: Tree,
  projectRoot: string,
  name: string,
): void {
  for (const { root, targets } of getProjects(tree).values()) {
    // A backend has the CONNECTION_STRING of its db package too.
    if (!isDbPackage(tree, root, targets)) continue;
    const other = readAddress(tree, root, targets);
    if (other?.isLocal && other.database.name === name) {
      throw new Error(
        `${root} already has the database ${JSON.stringify(name)} on the local Postgres, and the up target of ${projectRoot} would apply its migrations to it. Give ${projectRoot} a database of its own with --database <name>.`,
      );
    }
  }
}

/**
 * The client is generated, so Git ignores it, under a heading of its own:
 * addLines would put the line under the last heading of the file. The
 * group-prisma-clients-and-quote-database migration calls it.
 */
export function ignoreClient(tree: Tree, projectRoot: string): void {
  const line = `${projectRoot}/src/prisma`;
  const content = tree.read('.gitignore', 'utf-8') ?? '';
  if (content.split(/\r?\n/).some((entry) => entry.trim() === line)) return;
  // The whole line, so an edited copy of the heading is not taken for it.
  const heading = new RegExp(`^${clientHeading}$`, 'm');
  tree.write(
    '.gitignore',
    heading.test(content)
      ? content.replace(heading, () => `${clientHeading}\n${line}`)
      : `${content.replace(/[\r\n]+$/, '')}\n\n${clientHeading}\n${line}\n`,
  );
}

interface PackageIdentity {
  projectRoot: string;
  rootOffset: string;
  packageName: string;
  database: LocalDatabase;
}

function writePackage(tree: Tree, identity: PackageIdentity): void {
  const { projectRoot, rootOffset, packageName, database } = identity;
  writeJson(tree, `${projectRoot}/package.json`, {
    name: packageName,
    version: '0.0.1',
    private: true,
    type: 'module',
    main: './dist/index.js',
    module: './dist/index.js',
    types: './dist/index.d.ts',
    exports: {
      './package.json': './package.json',
      '.': exportOf('index'),
      './testing': exportOf('testing'),
    },
    dependencies: packageDependencies,
    // The migration image installs the CLI from here.
    devDependencies: {
      '@types/pg': versions['@types/pg'],
      // src/testing.ts builds its template of the migrations with it.
      '@zukhruf/testing': zukhrufVersion,
      prisma: versions.prisma,
    },
    nx: {
      targets: localDatabaseTargets(rootOffset, database),
    },
  });
  const base = `${rootOffset}tsconfig.base.json`;
  writeJson(tree, `${projectRoot}/tsconfig.json`, {
    extends: base,
    files: [],
    include: [],
    references: [
      { path: './tsconfig.lib.json' },
      { path: './tsconfig.test.json' },
      { path: './tsconfig.scripts.json' },
    ],
  });
  // The base emits declarations only. The build emits JavaScript too, and
  // rewrites the `.ts` imports of the generated client to `.js`.
  writeJson(tree, `${projectRoot}/tsconfig.lib.json`, {
    extends: base,
    compilerOptions: {
      outDir: 'dist',
      rootDir: 'src',
      tsBuildInfoFile: 'dist/tsconfig.lib.tsbuildinfo',
      emitDeclarationOnly: false,
      rewriteRelativeImportExtensions: true,
      types: ['node'],
    },
    include: ['src/**/*.ts'],
    exclude: ['src/**/*.test.ts'],
  });
  writeJson(tree, `${projectRoot}/tsconfig.test.json`, {
    extends: base,
    compilerOptions: {
      outDir: 'out-tsc',
      rootDir: 'src',
      tsBuildInfoFile: 'out-tsc/tsconfig.test.tsbuildinfo',
      types: ['node'],
    },
    include: ['src/**/*.test.ts'],
    references: [{ path: './tsconfig.lib.json' }],
  });
  writeJson(
    tree,
    `${projectRoot}/tsconfig.scripts.json`,
    scriptsTsconfig(rootOffset, dbScripts),
  );
  tree.write(`${projectRoot}/eslint.config.mjs`, eslintConfig(rootOffset));
  tree.write(`${projectRoot}/prisma.config.ts`, prismaConfigTs);
  tree.write(`${projectRoot}/schema.prisma`, schemaPrisma);
  // The migration image copies models/, so it is in Git before the first model.
  tree.write(`${projectRoot}/models/.gitkeep`, '');
  tree.write(
    `${projectRoot}/migrations/migration_lock.toml`,
    migrationLockToml,
  );
  tree.write(`${projectRoot}/src/index.ts`, indexTs);
  tree.write(`${projectRoot}/src/testing.ts`, testingTs);
  tree.write(
    `${projectRoot}/src/index.test.ts`,
    databaseTestTs({ client: './index.ts', testing: './testing.ts' }),
  );
  tree.write(`${projectRoot}/.env.example`, envExample(database));
  if (!tree.exists(`${projectRoot}/.env`)) {
    tree.write(`${projectRoot}/.env`, envExample(database));
  }
  tree.write(
    `${projectRoot}/Dockerfile.migration`,
    migrationDockerfile({ projectRoot, packageName }),
  );
}

/** `npm ci --workspace` of the migration image needs the package in `workspaces`. */
function addWorkspace(tree: Tree, projectRoot: string): void {
  updateJson(tree, 'package.json', (packageJson: { workspaces?: string[] }) => {
    const workspaces = packageJson.workspaces ?? [];
    if (
      !workspaces.includes(projectRoot) &&
      !workspaces.includes(`${posix.dirname(projectRoot)}/*`)
    ) {
      packageJson.workspaces = [...workspaces, projectRoot];
    }
    return packageJson;
  });
}

/**
 * The plugin gives the Prisma targets. `migrate:check` runs before each
 * typecheck (ADR 0018). init runs `generate` before each task that reads the
 * client and hashes it (ADR 0019).
 */
function mergePrismaNxJson(tree: Tree): void {
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.plugins = placePlugin(nxJson.plugins ?? [], '@zukhruf/nx/prisma');
    addMigrateCheck(nxJson);
    return nxJson;
  });
}

/**
 * `migrate:check` in `targetDefaults.typecheck`, as `format:check` is, so a
 * schema change without its migration fails the typecheck of the db package
 * (ADR 0018). The generator and the add-migrate-check migration call it.
 */
export function addMigrateCheck(nxJson: NxJsonConfiguration): void {
  updateTargetDefault(nxJson, 'typecheck', (entry) => ({
    ...entry,
    dependsOn: unique([...(entry.dependsOn ?? []), 'migrate:check', '...']),
  }));
}

/**
 * The backend declares CONNECTION_STRING, connects the client in startup.ts
 * before it serves, and disconnects it when terminus gets SIGTERM. Its serve
 * runs the up target of the db package first. Each step is skipped when the
 * backend already has it.
 */
function wireBackend(
  tree: Tree,
  backendRoot: string,
  packageName: string,
  connectionString: string,
) {
  const serverBuild = serverBuildOf(tree, backendRoot);
  const purpose = 'wire the database into it';
  const envPath = `${backendRoot}/src/env.ts`;
  if (!tree.read(envPath, 'utf-8')?.includes('CONNECTION_STRING:')) {
    insertAt(
      tree,
      envPath,
      envSchemaMarker,
      `${envSchemaMarker}  // The Postgres database of ${packageName}.\n  CONNECTION_STRING: z.string().min(1),\n`,
      purpose,
    );
  }
  addEnvEntry(
    tree,
    `${backendRoot}/.env.example`,
    'CONNECTION_STRING',
    connectionString,
  );
  if (tree.exists(`${backendRoot}/.env`)) {
    addEnvEntry(
      tree,
      `${backendRoot}/.env`,
      'CONNECTION_STRING',
      connectionString,
    );
  }

  const startupPath = `${backendRoot}/src/startup.ts`;
  const startup = tree.read(startupPath, 'utf-8') ?? '';
  if (!startup.includes(`from '${packageName}'`)) {
    // The placeholder of node-app goes; a startup.ts with code keeps it.
    tree.write(
      startupPath,
      startup === startupTs
        ? startupClientTs(packageName)
        : `${startup}\n${startupClientTs(packageName)}`,
    );
  }

  // The server queries the database before it listens, so the harness of its
  // tests starts it on one. A backend that an older node-app wrote has none.
  const harnessPath = `${backendRoot}/src/testing/server.ts`;
  const harness = tree.read(harnessPath, 'utf-8');
  if (harness !== null && !harness.includes('CONNECTION_STRING:')) {
    const processImport = "import { NodeCommand } from '@zukhruf/process';";
    insertAt(
      tree,
      harnessPath,
      processImport,
      `import { migrated } from '${packageName}/testing';\n${processImport}`,
      purpose,
    );
    insertAt(
      tree,
      harnessPath,
      harnessServerMarker,
      `${harnessDatabaseTs}${harnessServerMarker}`,
      purpose,
    );
    insertAt(
      tree,
      harnessPath,
      harnessEnvMarker,
      `${harnessEnvMarker}${harnessConnectionTs}`,
      purpose,
    );
  }

  const serverPath = `${backendRoot}/src/server.ts`;
  if (!tree.read(serverPath, 'utf-8')?.includes('prisma.$disconnect()')) {
    insertAt(
      tree,
      serverPath,
      "import './startup.ts';",
      "import { prisma } from './startup.ts';",
      purpose,
    );
    insertAt(
      tree,
      serverPath,
      "    log.info({ event: 'server.shutdown.started' });\n",
      "    log.info({ event: 'server.shutdown.started' });\n    await prisma.$disconnect();\n",
      purpose,
    );
  }

  updateJson(
    tree,
    `${backendRoot}/package.json`,
    (packageJson: PackageJson) => {
      packageJson.dependencies = addMissingKeys(
        packageJson.dependencies,
        serverBuild.dependenciesOn({
          name: packageName,
          dependencies: packageDependencies,
        }),
      );
      // serve starts the local Postgres and migrates it first, so the
      // backend and its portless target start on a machine with no database.
      // ^up reaches the db package through the import graph
      // (zukhruf/no-depends-on-project refuses a named project).
      const targets = packageJson.nx?.targets ?? {};
      const serve = targets['serve'] ?? {};
      packageJson.nx = {
        ...packageJson.nx,
        targets: {
          ...targets,
          serve: {
            ...serve,
            dependsOn: unique([...(serve.dependsOn ?? []), '^up']),
          },
        },
      };
      return packageJson;
    },
  );
  const testPath = `${backendRoot}/src/database.test.ts`;
  if (!tree.exists(testPath)) {
    tree.write(
      testPath,
      databaseTestTs({
        client: packageName,
        testing: `${packageName}/testing`,
      }),
    );
  }
}
