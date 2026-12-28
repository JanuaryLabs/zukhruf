import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import type { Bundler } from '../../generators/node-app/server-build/server-builds.ts';
import {
  type Stack,
  backendAlone,
  backendToday,
  withDatabase,
} from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceText } from '../../testing/replace-in.ts';
import { restoreHostServe } from '../../testing/restore-host-serve.ts';
import { restoreWatchWithoutCompileCache } from '../../testing/restore-watch-without-compile-cache.ts';
import keepCompileCacheInWatch from './keep-compile-cache-in-watch.ts';

const line =
  '      NODE_COMPILE_CACHE: ${BACKEND_WATCH:+/tmp/node-compile-cache}\n';
const logLevel = '      OTEL_LOG_LEVEL: ${OTEL_LOG_LEVEL:-warn}\n';
const environment = `    environment:
      NODE_ENV: production
      NODE_NO_WARNINGS: '1'
${logLevel}`;
const byHand =
  '{"NODE_COMPILE_CACHE":"${BACKEND_WATCH:+/tmp/node-compile-cache}"}';
const step = `keep-compile-cache-in-watch: compose.yml has no service backend with a part backend-build that this migration can change, so it stays, and each restart of the watch of apps/backend compiles its packages again. By hand: give the service that runs node --watch the environment ${byHand}`;

/** The workspace of `backendToday` before this migration. */
async function before(stack?: Stack, bundler?: Bundler): Promise<Tree> {
  const tree = await backendToday(stack, bundler);
  restoreWatchWithoutCompileCache(tree);
  assert.doesNotMatch(generatedFile(tree, 'compose.yml'), /NODE_COMPILE_CACHE/);
  return tree;
}

void test.each(
  (['esbuild', 'none'] as const).flatMap((bundler) => [
    { bundler, name: 'alone', stack: backendAlone },
    { bundler, name: 'with a db package', stack: withDatabase },
  ]),
  ({ bundler, name, stack }) =>
    test(`the service of a backend of --bundler=${bundler} ${name} ends as a fresh one, and a second run writes nothing`, async () => {
      const tree = await before(stack, bundler);

      const first = await keepCompileCacheInWatch(tree);
      const migrated = fileContents(tree);
      const second = await keepCompileCacheInWatch(tree);

      assert.equal(
        migrated.get('compose.yml'),
        generatedFile(await backendToday(stack, bundler), 'compose.yml'),
      );
      assert.deepEqual(first, { nextSteps: [] });
      assert.deepEqual(second, { nextSteps: [] });
      assert.deepEqual(fileContents(tree), migrated);
    }),
);

test('each of two backends gets the variable of its own watch', async () => {
  const stack: Stack = async (tree) => {
    await nodeAppGenerator(tree, { directory: 'apps/mail-worker' });
  };
  const tree = await before(stack);

  const { nextSteps } = await keepCompileCacheInWatch(tree);

  assert.equal(
    generatedFile(tree, 'compose.yml'),
    generatedFile(await backendToday(stack), 'compose.yml'),
  );
  assert.match(
    generatedFile(tree, 'compose.yml'),
    /NODE_COMPILE_CACHE: \$\{MAIL_WORKER_WATCH:\+/,
  );
  assert.deepEqual(nextSteps, []);
});

test('the keys, the values and the comments of a person stay', async () => {
  const tree = await before();
  replaceText(
    tree,
    'compose.yml',
    environment,
    `    # Ours.
    environment:
      NODE_ENV: development # for the stack traces
      # Read by our script.
      OURS: '0123'
${logLevel}`,
  );
  const own = generatedFile(tree, 'compose.yml');

  const { nextSteps } = await keepCompileCacheInWatch(tree);

  assert.equal(
    generatedFile(tree, 'compose.yml'),
    own.replace('    environment:\n      NODE_ENV: dev', (first) =>
      first.replace('      ', () => `${line}      `),
    ),
  );
  assert.deepEqual(nextSteps, []);
});

const variables = `      NODE_ENV: production
      NODE_NO_WARNINGS: '1'
${logLevel}`;

void test.each(
  [
    ['above it', '\n      # Why.\n', `\n${line}      # Why.\n`],
    [
      'above it at the start of the line',
      '\n# Why.\n',
      `\n${line}      # Why.\n`,
    ],
    [
      'of two lines above it at the start of the line',
      '\n# Why.\n# And how.\n',
      `\n${line}      # Why.\n      # And how.\n`,
    ],
    [
      'of two lines above it',
      '\n      # Why.\n\n      # And how.\n',
      `\n${line}      # Why.\n\n      # And how.\n`,
    ],
    [
      'above it, after a blank line',
      '\n\n      # Why.\n',
      `\n${line}\n      # Why.\n`,
    ],
    // yaml moves a comment beside a key of a map to a line of its own.
    ['beside environment', ' # Ours.\n', `\n      # Ours.\n${line}`],
    [
      'beside environment and one above it',
      ' # Ours.\n      # Why.\n',
      `\n      # Ours.\n${line}      # Why.\n`,
    ],
    [
      'beside environment and one above it, after a blank line',
      ' # Ours.\n\n      # Why.\n',
      `\n      # Ours.\n${line}\n      # Why.\n`,
    ],
  ] as const,
  ([place, own, migrated]) =>
    test(`the first variable keeps the comment ${place}`, async () => {
      const tree = await before();
      replaceText(
        tree,
        'compose.yml',
        environment,
        `    environment:${own}${variables}`,
      );

      const { nextSteps } = await keepCompileCacheInWatch(tree);

      assert.ok(
        generatedFile(tree, 'compose.yml').includes(
          `    environment:${migrated}${variables}`,
        ),
        generatedFile(tree, 'compose.yml'),
      );
      assert.deepEqual(nextSteps, []);
    }),
);

test('a switch of --bundler of a migrated backend keeps the service whose first variable has a comment', async () => {
  const tree = await before();
  replaceText(
    tree,
    'compose.yml',
    '      NODE_ENV: production\n',
    '      # why node env\n      NODE_ENV: production\n',
  );
  await keepCompileCacheInWatch(tree);
  const migrated = generatedFile(tree, 'compose.yml');

  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });

  assert.equal(generatedFile(tree, 'compose.yml'), migrated);
});

void test.each(
  [
    ['.env', 'NODE_COMPILE_CACHE=/mine\n'],
    ['.env', 'export NODE_COMPILE_CACHE=\n'],
    ['.env.example', 'NODE_COMPILE_CACHE=/mine\n'],
    ['Dockerfile', 'ENV NODE_COMPILE_CACHE=/mine\n'],
    ['Dockerfile', 'ENV OURS=1 \\\n  NODE_COMPILE_CACHE=/mine\n'],
  ] as const,
  ([file, text]) =>
    test(`a value of a person in ${file} is kept, with a next step: ${JSON.stringify(text)}`, async () => {
      const tree = await before();
      const path = `apps/backend/${file}`;
      tree.write(path, `${tree.read(path, 'utf-8') ?? ''}${text}`);
      const untouched = fileContents(tree);

      const { nextSteps } = await keepCompileCacheInWatch(tree);

      assert.deepEqual(fileContents(tree), untouched);
      assert.deepEqual(nextSteps, [
        `keep-compile-cache-in-watch: ${path} names NODE_COMPILE_CACHE, and a value in compose.yml would win over yours, so yours is kept and compose.yml stays. For the cache of the watch of apps/backend instead: remove yours, and give backend-build in compose.yml the environment ${byHand}`,
      ]);
    }),
);

test('a comment that names the variable is no value of a person', async () => {
  const tree = await before();
  for (const file of ['.env', 'Dockerfile']) {
    const path = `apps/backend/${file}`;
    tree.write(
      path,
      `${tree.read(path, 'utf-8') ?? ''}# NODE_COMPILE_CACHE=/mine\n`,
    );
  }

  const { nextSteps } = await keepCompileCacheInWatch(tree);

  assert.ok(generatedFile(tree, 'compose.yml').includes(line));
  assert.deepEqual(nextSteps, []);
});

void test.each(
  [
    [
      'another folder in the part',
      environment,
      `${environment}      NODE_COMPILE_CACHE: /cache\n`,
    ],
    [
      'an empty value in the part',
      environment,
      `${environment}      NODE_COMPILE_CACHE: ''\n`,
    ],
    [
      'a list in the part',
      environment,
      '    environment:\n      - NODE_ENV=production\n      - NODE_COMPILE_CACHE=/cache\n',
    ],
    [
      'the service itself',
      '      HOST: 0.0.0.0\n',
      '      HOST: 0.0.0.0\n      NODE_COMPILE_CACHE: /cache\n',
    ],
  ] as const,
  ([place, from, to]) =>
    test(`a NODE_COMPILE_CACHE of a person stays, with no next step: ${place}`, async () => {
      const tree = await before();
      replaceText(tree, 'compose.yml', from, to);
      const untouched = fileContents(tree);

      const { nextSteps } = await keepCompileCacheInWatch(tree);

      assert.deepEqual(fileContents(tree), untouched);
      assert.deepEqual(nextSteps, []);
    }),
);

void test.each(
  [
    [
      'an environment that is a list',
      environment,
      '    environment:\n      - NODE_ENV=production\n',
    ],
    [
      'an environment with an anchor',
      '    environment:\n      NODE_ENV: production\n',
      '    environment: &ours\n      NODE_ENV: production\n',
    ],
    [
      'a service that extends another one',
      '      service: backend-build${BACKEND_IMAGE:+-off}\n',
      '      service: ours\n',
    ],
    ['a file that is not valid YAML', 'services:\n', 'services: [\n'],
  ] as const,
  ([form, from, to]) =>
    test(`a compose.yml that the migration cannot change stays, with a next step: ${form}`, async () => {
      const tree = await before();
      replaceText(tree, 'compose.yml', from, to);
      const untouched = generatedFile(tree, 'compose.yml');

      const { nextSteps } = await keepCompileCacheInWatch(tree);

      assert.equal(generatedFile(tree, 'compose.yml'), untouched);
      assert.deepEqual(nextSteps, [step]);
    }),
);

void test.each(
  [
    ['a merge key', '\n    <<: *b\n    image: jobs\n    env_file: jobs.env'],
    ['an alias', ' *b'],
  ] as const,
  ([form, body]) =>
    test(`a part that another service shares by ${form} stays, with a next step`, async () => {
      const tree = await before();
      replaceText(
        tree,
        'compose.yml',
        '  backend-build:\n',
        '  backend-build: &b\n',
      );
      replaceText(
        tree,
        'compose.yml',
        '\n  # Part of backend while BACKEND_IMAGE names',
        `\n  jobs:${body}\n\n  # Part of backend while BACKEND_IMAGE names`,
      );
      const untouched = generatedFile(tree, 'compose.yml');

      const { nextSteps } = await keepCompileCacheInWatch(tree);

      assert.equal(generatedFile(tree, 'compose.yml'), untouched);
      assert.deepEqual(nextSteps, [step]);
    }),
);

test('a serve in the stack with no compose.yml gets a next step', async () => {
  const tree = await before();
  tree.delete('compose.yml');

  const { nextSteps } = await keepCompileCacheInWatch(tree);

  assert.equal(tree.exists('compose.yml'), false);
  assert.deepEqual(nextSteps, [step]);
});

test('a backend whose serve runs on this machine stays, with no next step', async () => {
  const tree = await backendToday();
  restoreHostServe(tree);
  const untouched = fileContents(tree);

  const { nextSteps } = await keepCompileCacheInWatch(tree);

  assert.deepEqual(fileContents(tree), untouched);
  assert.deepEqual(nextSteps, []);
});
