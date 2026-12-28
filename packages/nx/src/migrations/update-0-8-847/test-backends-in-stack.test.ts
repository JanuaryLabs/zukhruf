import assert from 'node:assert/strict';

import {
  type NxJsonConfiguration,
  type Tree,
  formatFiles,
  parseJson,
  readJson,
  updateJson,
} from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import authGenerator from '../../generators/auth/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreDefaultPorts } from '../../testing/restore-default-ports.ts';
import { restoreOptionalEndpoint } from '../../testing/restore-optional-endpoint.ts';
import { restoreProcessHarness } from '../../testing/restore-process-harness.ts';
import testBackendsInStack from './test-backends-in-stack.ts';

const name = 'test-backends-in-stack';
const backend = 'apps/backend';
const server = 'src/testing/server.ts';
const movedStep = `${name}: the tests of ${backend} start the service backend of compose.yml, so they need Docker, also in CI. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;

interface Shape {
  bundler: 'esbuild' | 'none';
  wired: 'alone' | 'with prisma' | 'with prisma and auth';
}

async function today({ bundler, wired }: Shape): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend, bundler });
  if (wired !== 'alone')
    await prismaGenerator(tree, { directory: 'packages/db', backend });
  if (wired === 'with prisma and auth')
    await authGenerator(tree, { backend, db: 'packages/db' });
  restoreDefaultPorts(tree);
  restoreOptionalEndpoint(tree);
  return tree;
}

function replaceLines(tree: Tree, path: string, lines: string): void {
  const content = generatedFile(tree, path);
  assert.ok(content.includes(lines), `${path} has ${lines}`);
  tree.write(
    path,
    content.replace(lines, () => ''),
  );
}

/** The workspace of `today` as the generators of 0.8.846 wrote it. */
async function before(shape: Shape): Promise<Tree> {
  const tree = await today(shape);
  restoreProcessHarness(tree);
  replaceLines(
    tree,
    'compose.yml',
    '    healthcheck:\n      start_period: 60s\n      start_interval: 250ms\n',
  );
  replaceLines(tree, 'compose.yml', ',telemetry-mcp:*');
  replaceLines(tree, '.gitignore', 'test-output/\n');
  replaceLines(
    tree,
    '.dockerignore',
    '**/test-output\n**/*.test.ts\napps/backend/src/testing\n',
  );
  replaceLines(
    tree,
    '.dockerignore',
    '# No image step reads it, and an edit of it would build the image again.\ncompose.yml\n',
  );
  updateJson(
    tree,
    'nx.json',
    (nxJson: { targetDefaults: { test: { inputs?: unknown } } }) => {
      delete nxJson.targetDefaults.test.inputs;
      return nxJson;
    },
  );
  await formatFiles(tree);
  return tree;
}

/** The files, a JSON file by its value, without the random secret of auth. */
const contents = (tree: Tree) =>
  new Map(
    [...fileContents(tree)].map(([path, content = '']): [string, unknown] => [
      path,
      path.endsWith('.json') && content !== ''
        ? parseJson(content)
        : content.replace(/^BETTER_AUTH_SECRET=.*$/m, 'BETTER_AUTH_SECRET='),
    ]),
  );

/** The two files of the tests and the manifest, which move together or not at all. */
const harnessFiles = (tree: Tree) =>
  ['src/app.test.ts', server, 'src/testing/stack.ts', 'package.json'].map(
    (file) => tree.read(`${backend}/${file}`, 'utf-8'),
  );

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test.each(
    ['alone', 'with prisma', 'with prisma and auth'] as const,
    (wired) =>
      test(`a backend of 0.8.846 with --bundler=${bundler}, ${wired}, ends as a fresh one, and a second run changes nothing`, async () => {
        const shape = { bundler, wired };
        const tree = await before(shape);

        const first = await testBackendsInStack(tree);
        const migrated = contents(tree);
        const second = await testBackendsInStack(tree);

        assert.deepEqual(migrated, contents(await today(shape)));
        assert.deepEqual(first, { nextSteps: [movedStep] });
        assert.deepEqual(contents(tree), migrated);
        assert.deepEqual(second, { nextSteps: [] });
      }),
  ),
);

test('a plain value that a person added to env becomes a setting of each test', async () => {
  const tree = await before({ bundler: 'esbuild', wired: 'with prisma' });
  replaceIn(tree, server, [
    ["        PORT: '0',\n", "        PORT: '0',\n        PAGE_SIZE: '20',\n"],
  ]);

  const { nextSteps } = await testBackendsInStack(tree);

  assert.deepEqual(nextSteps, [movedStep]);
  assert.match(
    generatedFile(tree, `${backend}/src/testing/stack.ts`),
    /^const settings = \{\n {2}DEPLOYMENT_ENVIRONMENT: 'test',\n {2}ALLOWED_ORIGINS: 'http:\/\/localhost',\n {2}PAGE_SIZE: '20',\n\};$/m,
  );
});

const unsafe = (entry: string) =>
  `the env of ${backend}/${server} has values that can mean something else in a container (${entry})`;
const editedHarness = `${backend}/${server} is not as the generators wrote it`;

void test.each(
  [
    {
      what: 'a URL in env',
      make: (tree: Tree) => {
        replaceIn(tree, server, [
          [
            "        PORT: '0',\n",
            "        PORT: '0',\n        MAIL_URL: 'http://127.0.0.1:2500',\n",
          ],
        ]);
      },
      cause: unsafe("MAIL_URL: 'http://127.0.0.1:2500',"),
    },
    {
      what: 'an expression in env',
      make: (tree: Tree) => {
        replaceIn(tree, server, [
          [
            "        PORT: '0',\n",
            "        PORT: '0',\n        TOKEN: process.env['TOKEN'],\n",
          ],
        ]);
      },
      cause: unsafe("TOKEN: process.env['TOKEN'],"),
    },
    {
      what: 'a variable of compose.yml in env',
      make: (tree: Tree) => {
        replaceIn(tree, server, [
          [
            "        PORT: '0',\n",
            "        PORT: '0',\n        BUILD_SHA: 'abc',\n",
          ],
        ]);
      },
      cause: unsafe("BUILD_SHA: 'abc',"),
    },
    {
      what: 'a changed value in env',
      make: (tree: Tree) => {
        replaceIn(tree, server, [["PORT: '0'", "PORT: '4000'"]]);
      },
      cause: editedHarness,
    },
    {
      what: 'a line outside env',
      make: (tree: Tree) => {
        replaceIn(tree, server, [
          [
            '  const owned = resources.move();\n',
            "  console.log('up');\n  const owned = resources.move();\n",
          ],
        ]);
      },
      cause: editedHarness,
    },
    {
      what: 'a test of its own in app.test.ts',
      make: (tree: Tree) => {
        const path = `${backend}/src/app.test.ts`;
        tree.write(
          path,
          `${generatedFile(tree, path)}\ntest('ours', () => {});\n`,
        );
      },
      cause: `${backend}/src/app.test.ts is not the test that node-app wrote`,
    },
    {
      what: 'another test that uses the harness',
      make: (tree: Tree) => {
        tree.write(
          `${backend}/src/items.test.ts`,
          "import { startServer } from './testing/server.ts';\n",
        );
      },
      cause: `${backend}/src/items.test.ts uses it`,
    },
    {
      what: 'a file beside the harness that uses it',
      make: (tree: Tree) => {
        tree.write(
          `${backend}/src/testing/client.ts`,
          "import { startServer } from './server.ts';\n",
        );
      },
      cause: `${backend}/src/testing/client.ts uses it`,
    },
    {
      what: 'a dynamic import of the harness as .js',
      make: (tree: Tree) => {
        tree.write(
          `${backend}/src/items.test.ts`,
          "const { startServer } = await import('./testing/server.js');\n",
        );
      },
      cause: `${backend}/src/items.test.ts uses it`,
    },
    {
      what: 'a file of another project that uses the harness',
      make: (tree: Tree) => {
        tree.write(
          'tools/load/run.ts',
          "export * from '../../apps/backend/src/testing/server';\n",
        );
      },
      cause: 'tools/load/run.ts uses it',
    },
    {
      what: 'a test that imports the harness by an alias',
      make: (tree: Tree) => {
        tree.write(
          `${backend}/src/items.test.ts`,
          "import { startServer } from '#src/testing/server.ts';\n",
        );
      },
      cause: `${backend}/src/items.test.ts uses it`,
    },
    {
      what: 'a name in env that Docker Compose sets itself',
      make: (tree: Tree) => {
        replaceIn(tree, server, [
          ["        PORT: '0',\n", "        PORT: '0',\n        PWD: 'x',\n"],
        ]);
      },
      cause: unsafe("PWD: 'x',"),
    },
    {
      what: 'the name of the laptop in env',
      make: (tree: Tree) => {
        replaceIn(tree, server, [
          [
            "        PORT: '0',\n",
            "        PORT: '0',\n        DB_HOST: 'host.docker.internal',\n",
          ],
        ]);
      },
      cause: unsafe("DB_HOST: 'host.docker.internal',"),
    },
    {
      what: 'a service with an env file of its own',
      make: (tree: Tree) => {
        tree.write(
          'compose.yml',
          generatedFile(tree, 'compose.yml').replace(
            '${BACKEND_ENV_FILE:-apps/backend/.env}',
            'ours.env',
          ),
        );
      },
      cause:
        'the service backend in compose.yml does not take the values of a test as the one of node-app does',
    },
    {
      what: 'a compose.yml that is no YAML',
      make: (tree: Tree) => {
        tree.write('compose.yml', 'services: [\n');
      },
      cause:
        'the service backend in compose.yml does not take the values of a test as the one of node-app does',
    },
  ],
  ({ what, make, cause }) =>
    test(`a backend with ${what} keeps its tests, one next step says why, and a second run changes nothing`, async () => {
      const tree = await before({ bundler: 'esbuild', wired: 'with prisma' });
      make(tree);
      const own = harnessFiles(tree);

      const { nextSteps } = await testBackendsInStack(tree);
      const migrated = contents(tree);
      const second = await testBackendsInStack(tree);

      assert.deepEqual(harnessFiles(tree), own);
      assert.equal(nextSteps.length, 1);
      assert.ok(
        nextSteps[0]?.startsWith(
          `${name}: ${backend} keeps the tests that start its server as a process, because ${cause}. A test starts`,
        ),
        nextSteps[0],
      );
      assert.ok(
        nextSteps[0]?.includes(
          `node-app also writes ${backend}/Dockerfile again, so put your own lines back from git`,
        ),
        nextSteps[0],
      );
      assert.deepEqual(contents(tree), migrated);
      assert.deepEqual(second, { nextSteps });
    }),
);

test('a value that a person gave the health check or the hosts stays, and one next step has the host that a test needs', async () => {
  const tree = await before({ bundler: 'esbuild', wired: 'alone' });
  const compose = generatedFile(tree, 'compose.yml')
    .replace(
      '    env_file:\n',
      '    healthcheck:\n      disable: true\n    env_file:\n',
    )
    .replace('127.0.0.1:*,localhost:*', 'mcp.acme.test');
  tree.write('compose.yml', compose);

  const { nextSteps } = await testBackendsInStack(tree);

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.deepEqual(nextSteps, [
    `${name}: add telemetry-mcp:* to CLICKHOUSE_MCP_ALLOWED_HOSTS of the service telemetry-mcp in compose.yml, because without it that service refuses a test that turns on the profile telemetry`,
    movedStep,
  ]);
});

void test.each(
  [
    {
      what: 'of its own',
      content: 'node_modules\n**/*.test.ts\n',
      lines: `**/test-output, ${backend}/src/testing, compose.yml, apps/worker/src/testing`,
    },
    {
      what: 'that is missing',
      content: null,
      lines: `**/test-output, **/*.test.ts, ${backend}/src/testing, compose.yml, apps/worker/src/testing`,
    },
  ],
  ({ what, content, lines }) =>
    test(`a .dockerignore ${what} stays so, and one next step has the lines of all backends`, async () => {
      const tree = await before({ bundler: 'esbuild', wired: 'alone' });
      await nodeAppGenerator(tree, { directory: 'apps/worker' });
      if (content === null) tree.delete('.dockerignore');
      else tree.write('.dockerignore', content);

      const { nextSteps } = await testBackendsInStack(tree);

      assert.equal(tree.read('.dockerignore', 'utf-8'), content);
      assert.deepEqual(nextSteps, [
        `${name}: add these lines to the .dockerignore at the root, and create the file when it is missing, because without them each test run builds the image again: ${lines}`,
        movedStep,
      ]);
    }),
);

test('a .dockerignore that has every line gets no next step', async () => {
  const tree = await before({ bundler: 'esbuild', wired: 'alone' });
  tree.write(
    '.dockerignore',
    `**/test-output\n**/*.test.ts\n${backend}/src/testing\ncompose.yml\n`,
  );

  assert.deepEqual(await testBackendsInStack(tree), { nextSteps: [movedStep] });
});

test('a compose.yml line that a person has in the generated .dockerignore stays the only one', async () => {
  const tree = await before({ bundler: 'esbuild', wired: 'alone' });
  tree.write(
    '.dockerignore',
    `compose.yml\n${generatedFile(tree, '.dockerignore')}`,
  );

  await testBackendsInStack(tree);

  assert.equal(
    generatedFile(tree, '.dockerignore').match(/compose\.yml|No image/g)
      ?.length,
    1,
  );
});

test('a generated .dockerignore that a person cut down gets every line', async () => {
  const tree = await before({ bundler: 'esbuild', wired: 'alone' });
  tree.write('.dockerignore', '**/.sdk-it/.project-hash\ndocs\n');

  await testBackendsInStack(tree);

  assert.equal(
    generatedFile(tree, '.dockerignore'),
    `**/.sdk-it/.project-hash\n**/test-output\n**/*.test.ts\n${backend}/src/testing\ndocs\ncompose.yml\n`,
  );
});

test('the tests on Bun get the inputs of the tests on Node', async () => {
  const tree = await before({ bundler: 'esbuild', wired: 'alone' });
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.targetDefaults = {
      ...nxJson.targetDefaults,
      'test-bun': { inputs: ['default'] },
    };
    return nxJson;
  });

  await testBackendsInStack(tree);

  assert.deepEqual(
    readJson<NxJsonConfiguration>(tree, 'nx.json').targetDefaults?.['test-bun'],
    {
      inputs: [
        'default',
        '{workspaceRoot}/compose.yml',
        '{workspaceRoot}/.dockerignore',
      ],
    },
  );
});

test('a service whose anchor shares its keys gets no health check, one next step has it, and the tests still move', async () => {
  const tree = await before({ bundler: 'esbuild', wired: 'alone' });
  const compose = generatedFile(tree, 'compose.yml')
    .replace('\n  backend:\n', '\n  backend: &backend\n')
    .replace(',localhost:*', ',localhost:*,telemetry-mcp:*');
  tree.write('compose.yml', compose);

  const { nextSteps } = await testBackendsInStack(tree);

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.deepEqual(nextSteps, [
    `${name}: backend in compose.yml has an anchor or another profile, so it stays, and each of its tests waits 5 s for Docker. By hand: give it {"healthcheck":{"start_period":"60s","start_interval":"250ms"}}`,
    movedStep,
  ]);
});

test('a backend whose own files use @zukhruf/process keeps the package', async () => {
  const tree = await before({ bundler: 'esbuild', wired: 'alone' });
  tree.write(
    `${backend}/src/convert.ts`,
    "import { Command } from '@zukhruf/process';\n",
  );

  await testBackendsInStack(tree);

  assert.match(
    generatedFile(tree, `${backend}/package.json`),
    /"@zukhruf\/process"/,
  );
});

test('a repo with no backend stays as it is', async () => {
  const tree = generatorTree();
  await prismaGenerator(tree, { directory: 'packages/db' });
  const own = fileContents(tree);

  assert.deepEqual(await testBackendsInStack(tree), { nextSteps: [] });
  assert.deepEqual(fileContents(tree), own);
});
