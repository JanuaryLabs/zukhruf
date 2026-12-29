import assert from 'node:assert/strict';

import { type Tree, parseJson } from '@nx/devkit';
import { parse } from 'yaml';

import { test } from '@zukhruf/parameterized-test';

import { composePath } from '../../generators/compose.ts';
import { freshBackend } from '../../testing/backend-today.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { replaceText } from '../../testing/replace-in.ts';
import addTraceViewer from './add-trace-viewer.ts';

const envFiles = ['.env.example', '.env'];

/** A workspace as node-app wrote it before the telemetry had a viewer. */
async function before(): Promise<Tree> {
  const tree = await freshBackend();
  for (const part of [
    `      - source: telemetry-clickhouse-viewer
        target: /etc/clickhouse-server/config.d/viewer.xml
`,
    `    ports:
      - 127.0.0.1:\${TELEMETRY_UI_PORT:-0}:8123
    labels:
      portless.enable: 'false'
`,
    ' Its password is public, so the port stays on 127.0.0.1, and viewer.xml keeps web pages out.',
  ])
    replaceText(tree, composePath, part, '');
  tree.write(
    composePath,
    generatedFile(tree, composePath).replace(
      /^ {2}telemetry-clickhouse-viewer:\n(?: {4}.*\n|\n(?= {4}))+/m,
      '',
    ),
  );
  for (const path of envFiles)
    tree.write(
      path,
      generatedFile(tree, path).replace(/^TELEMETRY_UI_PORT=.*\n/m, ''),
    );
  return tree;
}

const uiPort = (tree: Tree, path: string) =>
  /^TELEMETRY_UI_PORT=(2\d{4})$/m.exec(generatedFile(tree, path))?.[1] ??
  assert.fail(`${path} has no drawn port`);

test('a telemetry with no viewer ends as a fresh one, and a second run writes nothing', async () => {
  const tree = await before();
  const written = fileContents(tree);
  assert.doesNotMatch(generatedFile(tree, composePath), /viewer|TELEMETRY_UI/);

  const first = await addTraceViewer(tree);
  const migrated = fileContents(tree);
  const second = await addTraceViewer(tree);

  const port = uiPort(tree, '.env.example');
  const expected = new Map(written).set(
    composePath,
    generatedFile(await freshBackend(), composePath),
  );
  for (const path of envFiles)
    expected.set(path, `${written.get(path) ?? ''}TELEMETRY_UI_PORT=${port}\n`);
  assert.deepEqual(migrated, expected);
  assert.deepEqual([first, second], [{ nextSteps: [] }, { nextSteps: [] }]);
  assert.deepEqual(fileContents(tree), migrated);
});

test('the other keys and the comments of a person stay, and so does a telemetry that .env turns off', async () => {
  const tree = await before();
  replaceText(
    tree,
    composePath,
    `/config.d/telemetry.xml
      - source: telemetry-clickhouse-users
`,
    `/config.d/telemetry.xml
      # limits
      - source: telemetry-clickhouse-users
`,
  );
  replaceText(
    tree,
    composePath,
    `    mem_limit: 512m
`,
    `    mem_limit: 1g # mine
    ports: ['127.0.0.1:9000:9000']
    labels:
      team: core
`,
  );
  replaceText(tree, '.env', 'backend,telemetry', 'backend');

  const { nextSteps } = await addTraceViewer(tree);

  const compose = generatedFile(tree, composePath);
  assert.match(compose, /mem_limit: 1g # mine\n/);
  assert.match(compose, /# limits\n +- source: telemetry-clickhouse-users\n/);
  assert.partialDeepStrictEqual(parse(compose), {
    services: {
      'telemetry-clickhouse': {
        ports: [
          '127.0.0.1:9000:9000',
          '127.0.0.1:${TELEMETRY_UI_PORT:-0}:8123',
        ],
        labels: { team: 'core', 'portless.enable': 'false' },
      },
    },
  });
  assert.match(generatedFile(tree, '.env'), /^COMPOSE_PROFILES=backend$/m);
  assert.equal(uiPort(tree, '.env'), uiPort(tree, '.env.example'));
  assert.deepEqual(nextSteps, []);
});

void test.each(
  [
    {
      change: 'a port 8123 of its own',
      from: '    image: clickhouse/clickhouse-server:latest-alpine\n',
      to: "    image: clickhouse/clickhouse-server:latest-alpine\n    ports: ['8123:8123']\n",
    },
    {
      change: 'an anchor',
      from: '  telemetry-clickhouse:\n    profiles:',
      to: '  telemetry-clickhouse: &clickhouse\n    profiles:',
    },
    {
      change: 'configs that are an alias',
      from: /^ {4}configs:\n(?: {6}.*\n)+/m,
      to: '    configs: *mounts\n',
      root: 'x-mounts: &mounts [telemetry-clickhouse-server]\n',
    },
  ],
  ({ change, from, to, root = '' }) =>
    test(`a service with ${change} stays, with one next step that gives the keys, and gets no port`, async () => {
      const tree = await before();
      const compose = generatedFile(tree, composePath);
      const own = compose.replace(from, () => to);
      assert.notEqual(own, compose);
      tree.write(composePath, `${root}${own}`);
      const written = fileContents(tree);

      const { nextSteps } = await addTraceViewer(tree);

      assert.deepEqual(fileContents(tree), written);
      assert.equal(nextSteps.length, 1);
      const [, keys = ''] = /: (\{.*\})$/s.exec(nextSteps[0] ?? '') ?? [];
      assert.partialDeepStrictEqual(
        parse(generatedFile(await freshBackend(), composePath)),
        parseJson(keys),
      );
    }),
);

test('a workspace with no telemetry stays as it is', async () => {
  const tree = generatorTree();
  const written = fileContents(tree);

  assert.deepEqual(await addTraceViewer(tree), { nextSteps: [] });
  assert.deepEqual(fileContents(tree), written);
});
