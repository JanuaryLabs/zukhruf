import assert from 'node:assert/strict';
import { join } from 'node:path';

import { type Tree, readJson, readJsonFile, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import authGenerator from '../../generators/auth/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { appPackageVersions } from '../../generators/versions.ts';
import { type Stack, backendAlone } from '../../testing/backend-today.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import {
  type Bundler,
  type BackendManifest as Manifest,
  imageCommands as commands,
  removeOpentelemetry,
} from '../../testing/remove-opentelemetry.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreLogFile } from '../../testing/restore-log-file.ts';
import { restoreProcessHarness } from '../../testing/restore-process-harness.ts';
import openOpentelemetryApiRange from './open-opentelemetry-api-range.ts';
import startBackendsWithOpentelemetry from './start-backends-with-opentelemetry.ts';

const name = 'start-backends-with-opentelemetry';
const root = 'apps/backend';
const api = '@opentelemetry/api';
const adr =
  'https://github.com/JanuaryLabs/zukhruf/blob/main/packages/nx/docs/adr/0042-node-app-writes-an-opentelemetry-start-and-node-loads-env-and-instrumentation-before-the-server.md';
const movedStep = `${name}: ${root} starts OpenTelemetry when OTEL_EXPORTER_OTLP_ENDPOINT is set. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;
const staysStep = `${name}: ${root} stays as it is, because each part needs the others. By hand: write ${root}/src/instrumentation.ts, add @hono/otel, @opentelemetry/api, @opentelemetry/sdk-node, @opentelemetry/semantic-conventions, and start the server with node --import ./src/env.ts --import ./src/instrumentation.ts src/server.ts in the first line of src/server.ts, the CMD of the Dockerfile and src/testing/server.ts, as a new node-app has them: ${adr}`;

const today = async (stack: Stack, bundler: Bundler) => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root, bundler });
  await stack(tree);
  // test-backends-in-stack then replaces it.
  restoreProcessHarness(tree);
  return tree;
};

const fullStack: Stack = async (tree) => {
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: root, web: 'apps/web' });
  await prismaGenerator(tree, { directory: 'packages/db', backend: root });
  await authGenerator(tree, {
    backend: root,
    db: 'packages/db',
    web: 'apps/web',
  });
};

/** The workspace of `today` as node-app 0.8.815 and the same generators wrote it. */
async function before(
  stack: Stack = backendAlone,
  bundler: Bundler = 'esbuild',
): Promise<Tree> {
  const tree = await today(stack, bundler);
  removeOpentelemetry(tree, bundler);
  replaceIn(tree, 'src/testing/server.ts', [
    [
      `      nodeOptions: [
        '--import',
        './src/env.ts',
        '--import',
        './src/instrumentation.ts',
      ],
`,
      '',
    ],
  ]);
  const startup = `${root}/src/startup.ts`;
  tree.write(startup, `import './env.ts';\n\n${generatedFile(tree, startup)}`);
  return tree;
}

/** Each file by path: a JSON file by its value, any other by its text, without the secret of auth. */
function contents(tree: Tree): Map<string, unknown> {
  return new Map(
    [...changes(tree)]
      .filter(([, content]) => content !== undefined)
      .map(([path, content = '']) => [
        path,
        path.endsWith('.json')
          ? readJson(tree, path)
          : content.replace(/^BETTER_AUTH_SECRET=.*$/m, 'BETTER_AUTH_SECRET='),
      ]),
  );
}

void test.each(
  [
    { label: 'esbuild', stack: backendAlone, bundler: 'esbuild' },
    { label: 'none', stack: backendAlone, bundler: 'none' },
    {
      label: 'esbuild, wired by pair, prisma and auth',
      stack: fullStack,
      bundler: 'esbuild',
    },
    {
      label: 'none, wired by pair, prisma and auth',
      stack: fullStack,
      bundler: 'none',
    },
  ] as const,
  ({ label, stack, bundler }) =>
    test(`an untouched backend of --bundler=${label}, ends as a fresh one, and a second run changes nothing`, async () => {
      const fresh = await today(stack, bundler);
      // The migration of 0.8.841 then removes the log file.
      restoreLogFile(fresh);
      const tree = await before(stack, bundler);

      const { nextSteps } = await startBackendsWithOpentelemetry(tree);

      assert.deepEqual(contents(tree), contents(fresh));
      assert.deepEqual(nextSteps, [movedStep]);
      const migrated = changes(tree);
      const { nextSteps: again } = await startBackendsWithOpentelemetry(tree);
      assert.deepEqual(changes(tree), migrated);
      assert.deepEqual(again, []);
    }),
);

test('a backend with its own instrumentation.ts stays, and one next step names the file', async () => {
  const tree = await before();
  tree.write(`${root}/src/instrumentation.ts`, 'export {};\n');
  const untouched = changes(tree);

  const { nextSteps } = await startBackendsWithOpentelemetry(tree);

  assert.deepEqual(changes(tree), untouched);
  assert.deepEqual(nextSteps, [
    `${name}: ${root}/src/instrumentation.ts is your own, so ${root} stays as it is. node-app writes this file now: compare the two, and the start command, with ${adr}`,
  ]);
});

void test.each(
  [
    {
      file: 'src/server.ts',
      change: 'flushes with a limit of its own',
      make: (tree: Tree) => {
        replaceIn(tree, 'src/server.ts', [
          ['    await flushLogs();\n', '    await flushLogs(5);\n'],
        ]);
      },
      step: 'lost the lines node-app wrote. It needs the first line #!/usr/bin/env -S node --import ./src/env.ts --import ./src/instrumentation.ts, and await shutdownTelemetry() of src/instrumentation.ts after await flushLogs() in onSignal',
    },
    {
      file: 'src/app.ts',
      change: 'logs with another config',
      make: (tree: Tree) => {
        replaceIn(tree, 'src/app.ts', [
          ['  requestLogging(config),\n', '  requestLogging(mine),\n'],
        ]);
      },
      step: 'lost the lines node-app wrote. It needs httpInstrumentationMiddleware() of @hono/otel between contextStorage() and requestLogging(config)',
    },
    {
      file: 'src/app.ts',
      change: 'imports hono/route already',
      make: (tree: Tree) => {
        replaceIn(tree, 'src/app.ts', [
          [
            "import { HTTPException } from 'hono/http-exception';\n",
            "import { HTTPException } from 'hono/http-exception';\nimport { matchedRoutes, routePath } from 'hono/route';\n",
          ],
        ]);
      },
      step: 'lost the lines node-app wrote. It needs httpInstrumentationMiddleware() of @hono/otel between contextStorage() and requestLogging(config)',
    },
    {
      file: 'src/logging.ts',
      change: 'reads the service name',
      make: (tree: Tree) => {
        replaceIn(tree, 'src/logging.ts', [
          ["  service: 'backend',\n", '  service: process.env.SERVICE,\n'],
        ]);
      },
      step: 'lost the lines node-app wrote. It needs an exported service, and traceContext() of @zukhruf/evlog/opentelemetry first in plugins',
    },
    {
      file: 'src/env.ts',
      change: 'has no LOG_PRETTY',
      make: (tree: Tree) => {
        replaceIn(tree, 'src/env.ts', [
          ["  LOG_PRETTY: z.enum(['true', 'false']).optional(),\n", ''],
        ]);
      },
      step: 'lost the lines node-app wrote. It needs OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional()',
    },
    {
      file: 'src/startup.ts',
      change: 'reads a binding of env.ts',
      make: (tree: Tree) => {
        replaceIn(tree, 'src/startup.ts', [
          ["import './env.ts';\n\n", "import { env } from './env.ts';\n\n"],
        ]);
      },
      step: 'lost the lines node-app wrote. It needs no import of ./env.ts, which the start command loads',
    },
    {
      file: 'Dockerfile',
      change: 'starts another program',
      make: (tree: Tree) => {
        replaceIn(tree, 'Dockerfile', [
          ['CMD ["node", "--enable', 'CMD ["bun", "--enable'],
        ]);
      },
      step: `lost the lines node-app wrote. It needs the last line ${commands.esbuild[0]}`,
    },
    {
      file: 'package.json',
      change: 'turns splitting off',
      step: 'has a build target that node-app did not write. A bundle needs src/env.ts and src/instrumentation.ts in additionalEntryPoints, and splitting: true in esbuildOptions',
      make: (tree: Tree) => {
        updateJson(tree, `${root}/package.json`, (manifest: Manifest) => {
          if (manifest.nx.targets.build.options !== undefined)
            manifest.nx.targets.build.options.esbuildOptions.splitting = false;
          return manifest;
        });
      },
    },
    {
      file: 'package.json',
      change: 'has its own serve command',
      step: 'has a serve target with its own command. It needs --import ./src/env.ts --import ./src/instrumentation.ts',
      make: (tree: Tree) => {
        updateJson(
          tree,
          `${root}/package.json`,
          (manifest: { nx: { targets: { serve: object } } }) => {
            Object.assign(manifest.nx.targets.serve, {
              command: 'node src/server.ts',
            });
            return manifest;
          },
        );
      },
    },
  ],
  ({ file, change, make, step }) =>
    test(`a backend whose ${file} ${change} stays as a whole, and the next steps name the file and what it needs`, async () => {
      const tree = await before();
      make(tree);
      const untouched = changes(tree);

      const { nextSteps } = await startBackendsWithOpentelemetry(tree);

      assert.deepEqual(changes(tree), untouched);
      assert.deepEqual(nextSteps, [
        `${name}: ${root}/${file} ${step}`,
        staysStep,
      ]);
    }),
);

test('a test harness that a person changed holds nothing back, and a next step names it', async () => {
  const tree = await before();
  replaceIn(tree, 'src/testing/server.ts', [
    ["join(import.meta.dirname, '../..')", 'process.cwd()'],
  ]);
  const harness = generatedFile(tree, `${root}/src/testing/server.ts`);

  const { nextSteps } = await startBackendsWithOpentelemetry(tree);

  assert.ok(tree.exists(`${root}/src/instrumentation.ts`));
  assert.equal(generatedFile(tree, `${root}/src/testing/server.ts`), harness);
  assert.deepEqual(nextSteps, [
    movedStep,
    `${name}: ${root}/src/testing/server.ts lost the lines node-app wrote. Start the server of the tests with node --import ./src/env.ts --import ./src/instrumentation.ts: without them, no test checks its environment`,
  ]);
});

test('an image and a serve with no NODE_NO_WARNINGS get only OTEL_LOG_LEVEL, because their logging.ts logs no warning of Node', async () => {
  const tree = await before();
  replaceIn(tree, 'Dockerfile', [
    [
      '# logging.ts logs each warning as JSON; Node prints no line of its own.\nENV NODE_NO_WARNINGS=1\n',
      '',
    ],
  ]);
  updateJson(tree, `${root}/package.json`, (manifest: Manifest) => {
    delete manifest.nx.targets.serve.options.env['NODE_NO_WARNINGS'];
    return manifest;
  });

  await startBackendsWithOpentelemetry(tree);

  const dockerfile = generatedFile(tree, `${root}/Dockerfile`);
  assert.ok(
    dockerfile.endsWith(`\nENV OTEL_LOG_LEVEL=warn\n${commands.esbuild[0]}\n`),
  );
  assert.doesNotMatch(dockerfile, /NODE_NO_WARNINGS/);
  assert.deepEqual(
    readJson<Manifest>(tree, `${root}/package.json`).nx.targets.serve.options
      .env,
    { NODE_ENV: 'production', OTEL_LOG_LEVEL: 'warn' },
  );
});

test('a backend that pins @opentelemetry/api 1.9.1 stays on 1.9.1, as a range that also takes the 1.10 of the SDK', async () => {
  const tree = await before();
  updateJson(tree, `${root}/package.json`, (manifest: Manifest) => {
    manifest.dependencies[api] = '1.9.1';
    return manifest;
  });

  await openOpentelemetryApiRange(tree);
  await startBackendsWithOpentelemetry(tree);

  const { dependencies } = readJson<Manifest>(tree, `${root}/package.json`);
  assert.equal(dependencies[api], '^1.9.1');
  assert.equal(
    dependencies['@opentelemetry/sdk-node'],
    appPackageVersions['@opentelemetry/sdk-node'],
  );
});

test('nx migrate opens the range before it moves the backends, and raises no package.json from 1.9 to 1.10', () => {
  const { generators, packageJsonUpdates } = readJsonFile<{
    generators: Record<string, { version: string }>;
    packageJsonUpdates: Record<
      string,
      { packages: Record<string, { version: string }> }
    >;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  // Nx sorts the migrations by version, and those of one version keep the order of the file.
  const names = Object.keys(generators);
  assert.ok(
    names.indexOf('open-opentelemetry-api-range') < names.indexOf(name),
  );
  assert.equal(
    generators['open-opentelemetry-api-range']?.version,
    generators[name]?.version,
  );
  assert.deepEqual(
    Object.values(packageJsonUpdates).flatMap(
      ({ packages }) => packages[api]?.version ?? [],
    ),
    ['1.9.0'],
  );
});
