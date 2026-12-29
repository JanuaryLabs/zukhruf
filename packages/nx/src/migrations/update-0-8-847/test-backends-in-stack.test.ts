import assert from 'node:assert/strict';

import { type Tree, formatFiles, parseJson, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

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

type Wired = 'alone' | 'with prisma';

async function today(wired: Wired): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend });
  if (wired === 'with prisma')
    await prismaGenerator(tree, { directory: 'packages/db', backend });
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
async function before(wired: Wired): Promise<Tree> {
  const tree = await today(wired);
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

/** The files, a JSON file by its value. */
const contents = (tree: Tree) =>
  new Map(
    [...fileContents(tree)].map(([path, content = '']): [string, unknown] => [
      path,
      path.endsWith('.json') && content !== '' ? parseJson(content) : content,
    ]),
  );

/** The two files of the tests and the manifest, which move together or not at all. */
const harnessFiles = (tree: Tree) =>
  ['src/app.test.ts', server, 'src/testing/stack.ts', 'package.json'].map(
    (file) => tree.read(`${backend}/${file}`, 'utf-8'),
  );

test('a plain value that a person added to env becomes a setting of each test', async () => {
  const tree = await before('with prisma');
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

void test.each(
  [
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
  ],
  ({ what, make, cause }) =>
    test(`a backend with ${what} keeps its tests, one next step says why, and a second run changes nothing`, async () => {
      const tree = await before('with prisma');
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

test('a .dockerignore of its own stays so, and one next step has the lines of all backends', async () => {
  const content = 'node_modules\n**/*.test.ts\n';
  const lines = `**/test-output, ${backend}/src/testing, compose.yml, apps/worker/src/testing`;
  const tree = await before('alone');
  await nodeAppGenerator(tree, { directory: 'apps/worker' });
  tree.write('.dockerignore', content);

  const { nextSteps } = await testBackendsInStack(tree);

  assert.equal(tree.read('.dockerignore', 'utf-8'), content);
  assert.deepEqual(nextSteps, [
    `${name}: add these lines to the .dockerignore at the root, and create the file when it is missing, because without them each test run builds the image again: ${lines}`,
    movedStep,
  ]);
});
