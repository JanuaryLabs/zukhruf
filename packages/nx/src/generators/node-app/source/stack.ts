import { posix } from 'node:path';

import type { Tree } from '@nx/devkit';

import { insertAt } from '../../insert-at.ts';
import { variablePrefix } from '../image/compose-service.ts';
import { collectorEndpoint } from '../image/telemetry.ts';
import type { App } from '../node-app.ts';
import { imageTagFor } from '../project/package-json.ts';

export const testingStackPath = (projectRoot: string) =>
  `${projectRoot}/src/testing/stack.ts`;

const fsImport = "import { TemporaryFiles } from '@zukhruf/fs';\n";
const lastSetting = "  ALLOWED_ORIGINS: 'http://localhost',\n";
const stackStart = '  const stack = resources.use(\n';
const stackVariables = '        variables: {\n';

const envFileEntry = (name: string) =>
  `          ${variablePrefix(name)}_ENV_FILE: join(envFile.path, '.env'),\n`;

/**
 * The harness of the black-box tests: they reach the app only over HTTP, as
 * tests/no-app-code-import and tests/no-backing-service-import of
 * @zukhruf/eslint ask.
 */
export function testingStackTs({
  name,
  projectName,
  rootOffset,
  port,
}: Pick<App, 'name' | 'projectName' | 'rootOffset' | 'port'>): string {
  const root = posix.join('../..', rootOffset).replace(/\/$/, '');
  return `import { hash } from 'node:crypto';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { ComposeStack } from '@zukhruf/compose-stack';
import { Docker } from '@zukhruf/docker';
import { DockerOwner } from '@zukhruf/docker-reaper';
${fsImport}
export { ComposeStackStartError } from '@zukhruf/compose-stack';

const root = join(import.meta.dirname, '${root}');
const clock = globalThis;
const environment = process.env;

const docker = await Docker.connect({ environment, clock });
const images = { lease: 'busybox:1.37.0', reaper: 'docker:28.5.2-cli' };
await Promise.all(
  Object.values(images).map(async (image) => {
    if ((await docker.images.inspect(image)) === undefined)
      await docker.images.pull(image);
  }),
);
const stacks = new ComposeStack({
  owner: new DockerOwner({ docker, images, clock }),
  environment,
  clock,
  name: '${imageTagFor(projectName)}',
  files: [join(root, 'compose.yml')],
});
const temporary = new TemporaryFiles();

/** What env.ts gets in each test: no value of a .env file or of the shell. */
const settings = {
  DEPLOYMENT_ENVIRONMENT: 'test',
  // Port 2 refuses at once, while fetch blocks port 9 itself and a service that is off takes about 5 s.
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2',
${lastSetting}};

export async function startServer(
  { name, signal }: Pick<TestContext, 'name' | 'signal'>,
  {
    variables = {},
    profiles = [],
  }: {
    variables?: Readonly<Record<string, string>> & {
      /** The profile telemetry sets it. */
      OTEL_EXPORTER_OTLP_ENDPOINT?: never;
    };
    profiles?: readonly string[];
  } = {},
) {
  await using resources = new AsyncDisposableStack();
  const given = {
    ...settings,
    ...(profiles.includes('telemetry') && {
      OTEL_EXPORTER_OTLP_ENDPOINT: '${collectorEndpoint}',
    }),
    ...variables,
  };
  // A bare name takes its value from the variables of the stack, as it is.
  const envFile = resources.use(
    await temporary.directory('${name}-env-', {
      files: { '.env': \`\${Object.keys(given).join('\\n')}\\n\` },
    }),
  );
${stackStart}    await stacks.start(
      {
        start: [
          '${name}',
          // The app waits for its start only, not until it answers.
          ...(profiles.includes('telemetry') ? ['telemetry-mcp'] : []),
        ],
        logDirectory: join(root, 'test-output/stacks/${name}', folder(name)),
${stackVariables}          ...given,
          COMPOSE_PROFILES: ['${name}', ...profiles].join(','),
          BUILD_SHA: 'test',
${envFileEntry(name)}        },
      },
      { signal },
    ),
  );
  const owned = resources.move();
  return {
    url: 'http://${name}:${port}',
    fetch: stack.fetch,
    stop: () => stack.stop('${name}', { signal }),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** A title can be longer than a file name may be. */
function folder(title: string): string {
  const words = title.replaceAll(/[^a-z0-9]+/gi, '-').slice(0, 80);
  return \`\${words}-\${hash('sha256', title).slice(0, 8)}\`;
}
`;
}

function readHarness(tree: Tree, projectRoot: string): string {
  const harness = tree.read(testingStackPath(projectRoot), 'utf-8');
  if (harness === null) {
    throw new Error(
      `${projectRoot} has no src/testing/stack.ts, so its tests start no stack. Run @zukhruf/nx:node-app ${projectRoot} first.`,
    );
  }
  return harness;
}

/** Adds lines to the settings of each test, unless the file has `key`. */
export function addTestSettings(
  tree: Tree,
  projectRoot: string,
  { key, lines, purpose }: { key: string; lines: string; purpose: string },
): void {
  if (readHarness(tree, projectRoot).includes(`${key}:`)) return;
  insertAt(
    tree,
    testingStackPath(projectRoot),
    lastSetting,
    `${lastSetting}${lines}`,
    purpose,
  );
}

/** Gives each test a database of its own, from `migrated` of the db package. */
export function connectTestDatabase(
  tree: Tree,
  { projectRoot, name }: Pick<App, 'projectRoot' | 'name'>,
  { packageName, purpose }: { packageName: string; purpose: string },
): void {
  const variable = `${variablePrefix(name)}_CONNECTION_STRING`;
  if (readHarness(tree, projectRoot).includes(`${variable}:`)) return;
  const additions: [marker: string, replacement: string][] = [
    [
      fsImport,
      `${fsImport}\nimport { migrated } from '${packageName}/testing';\n`,
    ],
    [
      stackStart,
      `  const database = resources.use(await migrated.database({ signal }));
  const connectionString = new URL(database.connectionString);
  connectionString.host = 'postgres:5432';
${stackStart}`,
    ],
    [
      stackVariables,
      `        containers: { postgres: database.containerId },\n${stackVariables}`,
    ],
    [
      envFileEntry(name),
      `${envFileEntry(name)}          ${variable}: connectionString.href,\n`,
    ],
  ];
  for (const [marker, replacement] of additions)
    insertAt(tree, testingStackPath(projectRoot), marker, replacement, purpose);
}
