import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  type NxJsonConfiguration,
  type Tree,
  formatFiles,
  readJson,
} from '@nx/devkit';
import * as ts from 'typescript';

import { addMissingKeys } from '../../generators/add-keys.ts';
import {
  type AppDirectory,
  appDirectory,
  projectNameOf,
} from '../../generators/app-directory.ts';
import {
  ComposeFileError,
  asRecord,
  composePath,
  moveComposeService,
  readComposeServices,
  replaceComposeValue,
} from '../../generators/compose.ts';
import {
  healthcheck,
  isWrittenService,
  variablePrefix,
} from '../../generators/node-app/image/compose-service.ts';
import { ignoreTests } from '../../generators/node-app/image/dockerignore.ts';
import { allowedHosts } from '../../generators/node-app/image/telemetry.ts';
import { declaredPort } from '../../generators/node-app/node-app.ts';
import { addStackInputs } from '../../generators/node-app/project/nx-json.ts';
import { testDependencies } from '../../generators/node-app/project/package-json.ts';
import { appTestTs } from '../../generators/node-app/source/app-test.ts';
import { testingServerTs } from '../../generators/node-app/source/harness.ts';
import {
  addTestSettings,
  connectTestDatabase,
  testingStackPath,
} from '../../generators/node-app/source/stack.ts';
import { ssh2Scripts } from '../../generators/root-dependencies.ts';
import { testingStackTsWithoutEndpoint } from '../require-otlp-endpoint/written-before-required-endpoint.ts';
import {
  nodeAppRoots,
  sourceFiles,
  updateJsonIfChanged,
} from '../workspace.ts';
import {
  allowedHostsBefore,
  appTestBefore,
  authEntriesBefore,
  databaseEntryBefore,
  databaseResourceBefore,
} from './written-before-stack-harness.ts';

const name = 'test-backends-in-stack';
const adr =
  'https://github.com/JanuaryLabs/zukhruf/blob/main/packages/nx/docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md';

/** What the generators and a person added to the harness of node-app. */
interface Harness {
  /** The db package that the tests take a database from. */
  packageName: string | undefined;
  /** The entries of `env` that node-app did not write. */
  settings: string[];
}

/**
 * #11416, ADR 0043 decision 12: a test of a backend starts the service of
 * compose.yml in a stack of its own, and no process.
 */
export default async function testBackendsInStack(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const roots = nodeAppRoots(tree);
  if (roots.length === 0) return { nextSteps: [] };
  updateJsonIfChanged(
    tree,
    'nx.json',
    readJson<NxJsonConfiguration>(tree, 'nx.json'),
    addStackInputs,
  );
  replaceComposeValue(
    tree,
    ['telemetry-mcp', 'environment', 'CLICKHOUSE_MCP_ALLOWED_HOSTS'],
    allowedHostsBefore,
    allowedHosts,
  );
  const missing = new Set(roots.flatMap((root) => ignoreTests(tree, root)));
  const nextSteps = [
    ...(missing.size === 0
      ? []
      : [
          `add these lines to the .dockerignore at the root, and create the file when it is missing, because without them each test run builds the image again: ${[...missing].join(', ')}`,
        ]),
    ...(refusesTests(tree)
      ? [
          `add telemetry-mcp:* to CLICKHOUSE_MCP_ALLOWED_HOSTS of the service telemetry-mcp in ${composePath}, because without it that service refuses a test that turns on the profile telemetry`,
        ]
      : []),
    ...roots.flatMap((root) => {
      const app = appDirectory(root);
      return [...addHealthcheck(tree, app), ...moveHarness(tree, app)];
    }),
  ];
  await formatFiles(tree);
  return { nextSteps: nextSteps.map((step) => `${name}: ${step}`) };
}

/** Whether the telemetry MCP server has allowed hosts, as a map or as a list, without the name by which a test reaches it. */
function refusesTests(tree: Tree): boolean {
  const service = readable(() => readComposeServices(tree)['telemetry-mcp']);
  const environment = JSON.stringify(asRecord(service)?.['environment'] ?? {});
  return (
    environment.includes('CLICKHOUSE_MCP_ALLOWED_HOSTS') &&
    !environment.includes('telemetry-mcp:*')
  );
}

function addHealthcheck(tree: Tree, app: AppDirectory): string[] {
  const service = writtenService(tree, app);
  if (service === undefined || Object.hasOwn(service, 'healthcheck')) return [];
  const { profiles: _, ...definition } = service;
  const keys = Object.entries(definition);
  const position = keys.findIndex(([key]) => key === 'image') + 1;
  const next = Object.fromEntries(
    keys.toSpliced(position, 0, ['healthcheck', healthcheck]),
  );
  if (
    moveComposeService(
      tree,
      { name: app.name, definition: next },
      { definition },
    )
  )
    return [];
  return [
    `${app.name} in ${composePath} has an anchor or another profile, so it stays, and each of its tests waits 5 s for Docker. By hand: give it ${JSON.stringify({ healthcheck })}`,
  ];
}

/** The service of the app, or undefined when the file has none as node-app writes it, or is no YAML. */
function writtenService(
  tree: Tree,
  app: AppDirectory,
): Record<string, unknown> | undefined {
  return readable(() =>
    isWrittenService(tree, app)
      ? asRecord(readComposeServices(tree)[app.name])
      : undefined,
  );
}

/** What `read` gives, or undefined when compose.yml is no YAML. */
function readable<Value>(read: () => Value): Value | undefined {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return undefined;
  }
}

function moveHarness(tree: Tree, app: AppDirectory): string[] {
  const { projectRoot } = app;
  const serverPath = `${projectRoot}/src/testing/server.ts`;
  const testPath = `${projectRoot}/src/app.test.ts`;
  const stackPath = testingStackPath(projectRoot);
  const text = tree.read(serverPath, 'utf-8');
  if (!text?.includes("'@zukhruf/process'")) return [];

  const port = declaredPort(tree, projectRoot);
  const stack = testingStackTsWithoutEndpoint({
    ...app,
    projectName: projectNameOf(tree, projectRoot),
    port: port ?? 3000,
  });
  const harness = readHarness(text);
  const unsafe = harness?.settings.filter(
    (entry) => !isSafeSetting(tree, entry, stack),
  );
  const others = sourceFiles(tree).filter(
    (path) => path !== testPath && usesHarness(tree, path, projectRoot),
  );
  const causes = [
    ...(harness === undefined
      ? [`${serverPath} is not as the generators wrote it`]
      : []),
    ...(unsafe === undefined || unsafe.length === 0
      ? []
      : [
          `the env of ${serverPath} has values that can mean something else in a container (${unsafe.join(' ')})`,
        ]),
    ...(isDeepStrictEqual(
      parts(tree.read(testPath, 'utf-8') ?? ''),
      parts(appTestBefore),
    )
      ? []
      : [`${testPath} is not the test that node-app wrote`]),
    ...(others.length === 0
      ? []
      : [`${others.join(', ')} ${others.length === 1 ? 'uses' : 'use'} it`]),
    ...(tree.exists(stackPath) ? [`${stackPath} is there`] : []),
    ...(takesTestValues(tree, app, { port, harness })
      ? []
      : [
          `the service ${app.name} in ${composePath} does not take the values of a test as the one of node-app does`,
        ]),
  ];
  if (harness === undefined || causes.length > 0)
    return [
      `${projectRoot} keeps the tests that start its server as a process, because ${causes.join('; ')}. A test starts the service ${app.name} of ${composePath} now (${adr}). By hand: run @zukhruf/nx:node-app ${projectRoot}, and then again each of prisma and auth that the backend has, which writes ${stackPath} and its devDependencies; node-app also writes ${projectRoot}/Dockerfile again, so put your own lines back from git; give the settings of ${stackPath} the values that you added to env; in each test, change the import to ./testing/stack.ts, startServer({ signal: t.signal }) to startServer(t), fetch of a server.url to server.fetch, and sha: null to sha: 'test'; then delete ${serverPath}, and @zukhruf/process from ${projectRoot}/package.json when nothing else imports it.`,
    ];

  const purpose = 'move the harness of the tests';
  tree.delete(serverPath);
  tree.write(stackPath, stack);
  tree.write(testPath, appTestTs(app.name));
  const { packageName, settings } = harness;
  if (packageName !== undefined)
    connectTestDatabase(tree, app, { packageName, purpose });
  const [first] = settings;
  if (first !== undefined)
    addTestSettings(tree, projectRoot, {
      key: settingName(first),
      lines: settings.map((entry) => `  ${entry}\n`).join(''),
      purpose,
    });
  moveDependencies(tree, projectRoot);
  return [
    `the tests of ${projectRoot} start the service ${app.name} of ${composePath}, so they need Docker, also in CI. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`,
  ];
}

/** Whether a text in the file names the harness, in any form: an import, `import()`, `mock.module` or `new URL`. */
function usesHarness(tree: Tree, path: string, projectRoot: string): boolean {
  const text = tree.read(path, 'utf-8') ?? '';
  if (!text.includes('server')) return false;
  const harness = `${projectRoot}/src/testing/server`;
  const names = (node: ts.Node): boolean => {
    if (!ts.isStringLiteralLike(node))
      return ts.forEachChild(node, names) ?? false;
    const specifier = node.text.replace(/\.[jt]s$/, '');
    return specifier.startsWith('.')
      ? posix.join(posix.dirname(path), specifier) === harness
      : path.startsWith(`${projectRoot}/`) &&
          specifier.endsWith('/testing/server');
  };
  return names(ts.createSourceFile(path, text, ts.ScriptTarget.Latest));
}

const settingName = (entry: string) => entry.slice(0, entry.indexOf(':'));

/** The imports, in any order, as the formatter of a repo sorts them, and the rest. */
function parts(text: string) {
  const lines = text.split(/\r?\n/);
  const isImport = (line: string) => /^import .*;$/.test(line);
  return {
    imports: lines.filter(isImport).toSorted(),
    body: lines
      .filter((line) => !isImport(line))
      .join('\n')
      .trim(),
  };
}

/** What was added to the harness, or undefined when it has another change. */
function readHarness(text: string): Harness | undefined {
  const own = readEnv(text);
  const written = readEnv(testingServerTs);
  const added = own.imports.filter((line) => !written.imports.includes(line));
  const packageName = /^import \{ migrated \} from '([^']+)\/testing';$/.exec(
    added[0] ?? '',
  )?.[1];
  const hasDatabase = packageName !== undefined;
  const expected = {
    imports: [...written.imports, ...added].toSorted(),
    code: hasDatabase
      ? written.code.replace(
          '  const server = ',
          `${databaseResourceBefore}\n  const server = `,
        )
      : written.code,
  };
  const entries = own.entries.filter((entry) => entry !== databaseEntryBefore);
  if (
    added.length !== Number(hasDatabase) ||
    own.entries.includes(databaseEntryBefore) !== hasDatabase ||
    !isDeepStrictEqual({ imports: own.imports, code: own.code }, expected) ||
    !written.entries.every((entry) => entries.includes(entry))
  )
    return undefined;
  return {
    packageName,
    settings: entries.filter((entry) => !written.entries.includes(entry)),
  };
}

/** The harness with the entries of its `env` apart. */
function readEnv(text: string) {
  const { imports, body } = parts(text);
  const [, before = '', env = '', after = ''] =
    /^(.*\n {6}env: \{\n)(.*?)( {6}\},\n.*)$/s.exec(body) ?? [];
  return {
    imports,
    code: before + after,
    entries: env
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== ''),
  };
}

/** Whether an entry of `env` gives the server in a container the same value: a path or a URL can name this machine, and Docker Compose reads some names itself. */
function isSafeSetting(tree: Tree, entry: string, stack: string): boolean {
  if (authEntriesBefore.includes(entry)) return true;
  if (!/^[A-Z][A-Z0-9_]*: '[^'\\/]*',$/.test(entry)) return false;
  const key = settingName(entry);
  return (
    !/^(?:COMPOSE_|DOCKER_|PATH$|HOME$|PWD$)/.test(key) &&
    !stack.includes(`${key}:`) &&
    !(tree.read(composePath, 'utf-8') ?? '').includes(key) &&
    !/localhost|host\.docker\.internal|\d+\.\d+\.\d+\.\d+|::/.test(entry)
  );
}

/** Whether the service still has each place where stack.ts gives it a value. */
function takesTestValues(
  tree: Tree,
  app: AppDirectory,
  { port, harness }: { port: number | undefined; harness: Harness | undefined },
): boolean {
  const service = writtenService(tree, app);
  if (service === undefined || port === undefined) return false;
  const variable = variablePrefix(app.name);
  const { environment } =
    asRecord(readComposeServices(tree)[`${app.name}-build`]) ?? {};
  return (
    isDeepStrictEqual(service['profiles'], [app.name]) &&
    JSON.stringify(service['env_file'] ?? '').includes(
      `\${${variable}_ENV_FILE`,
    ) &&
    JSON.stringify(service['ports'] ?? '').includes(`:${port}"`) &&
    String(asRecord(service['environment'])?.['PORT']) === String(port) &&
    (harness?.packageName === undefined ||
      String(asRecord(environment)?.['CONNECTION_STRING']).startsWith(
        `\${${variable}_CONNECTION_STRING`,
      ))
  );
}

function moveDependencies(tree: Tree, root: string): void {
  const usesProcess = sourceFiles(tree, root).some((path) =>
    tree.read(path, 'utf-8')?.includes('@zukhruf/process'),
  );
  updateJsonIfChanged(
    tree,
    'package.json',
    readJson<{ allowScripts?: Record<string, boolean> }>(tree, 'package.json'),
    (own) => {
      own.allowScripts = addMissingKeys(own.allowScripts, ssh2Scripts);
    },
  );
  const path = `${root}/package.json`;
  updateJsonIfChanged(
    tree,
    path,
    readJson<{ devDependencies?: Record<string, string> }>(tree, path),
    (own) => {
      const { '@zukhruf/process': processRange, ...rest } =
        own.devDependencies ?? {};
      own.devDependencies = addMissingKeys(
        usesProcess && processRange !== undefined
          ? { ...rest, '@zukhruf/process': processRange }
          : rest,
        testDependencies,
      );
    },
  );
}
