import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readComposeServices } from '../../generators/compose.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { restoreDefaultPorts } from '../../testing/restore-default-ports.ts';
import { restoreSharedImages } from '../../testing/restore-shared-images.ts';
import runProductionFromCompose from './run-production-from-compose.ts';

const name = 'run-production-from-compose';
const backend = 'apps/backend';

interface Shape {
  bundler: 'esbuild' | 'none';
  hasDatabase: boolean;
}

async function today({ bundler, hasDatabase }: Shape): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: backend, bundler });
  if (hasDatabase)
    await prismaGenerator(tree, { directory: 'packages/db', backend });
  restoreDefaultPorts(tree);
  restoreSharedImages(tree);
  return tree;
}

const url = 'postgresql://postgres:postgres@database:5432/acme';
const nested =
  'postgresql://postgres:${POSTGRES_PASSWORD:-postgres}@database:5432/acme';
const logging = `    logging:
      driver: json-file
      options:
        max-size: 10m
        max-file: '3'
`;

const redirected = (parts: string, images: string, variables: string) =>
  `${name}: With the new CONNECTION_STRING of ${parts} in compose.yml, which wins over the env file, an environment that gives CONNECTION_STRING to ${images} must set ${variables} instead, or its containers use the service database.`;
const bothRedirected = redirected(
  'migrate-build-off and backend-build-off',
  'MIGRATE_IMAGE and BACKEND_IMAGE',
  'MIGRATE_CONNECTION_STRING and BACKEND_CONNECTION_STRING',
);

/** The workspace of `today` with the compose.yml that 0.8.844 wrote. */
async function before(shape: Shape): Promise<Tree> {
  const tree = await today(shape);
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml')
      .replaceAll(logging, '')
      .replace(
        `    environment:
      CONNECTION_STRING: \${MIGRATE_CONNECTION_STRING:-${nested}}
    pull_policy: always
`,
        '    environment:\n      - CONNECTION_STRING\n',
      )
      .replace(`\${MIGRATE_CONNECTION_STRING:-${nested}}`, url)
      .replace(
        / {4}pull_policy: always\n {4}restart: unless-stopped\n(?: {4}environment:\n {6}CONNECTION_STRING: .*\n)?/,
        '',
      )
      .replace(nested, url)
      .replace(
        /(# Part of migrate while MIGRATE_IMAGE names an image: .*)/,
        '$1 The environment gives CONNECTION_STRING.',
      ),
  );
  return tree;
}

const written = {
  'backend-build-off': `  backend-build-off:
    profiles:
      - backend-build-off
    image: \${BACKEND_IMAGE:-acme-backend\${BACKEND_WATCH:+-watch}}
`,
  'migrate-build': `      dockerfile: packages/db/Dockerfile.migration
    environment:
      CONNECTION_STRING: ${url}
`,
  'migrate-build-off': `  migrate-build-off:
    profiles:
      - migrate-build-off
    image: \${MIGRATE_IMAGE:-acme-db-migrate}
    environment:
      - CONNECTION_STRING
`,
  database: `      retries: 15
    restart: unless-stopped
`,
};

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test.each([true, false], (hasDatabase) =>
    test(`a compose.yml of 0.8.844 with --bundler=${bundler} and ${hasDatabase ? 'a' : 'no'} database ends as a fresh one, ${hasDatabase ? 'with one next step for a production that has a CONNECTION_STRING' : 'with no next step'}, and a second run writes nothing`, async () => {
      const shape = { bundler, hasDatabase };
      const tree = await before(shape);
      const fresh = fileContents(await today(shape));
      assert.notDeepEqual(fileContents(tree), fresh);

      const first = await runProductionFromCompose(tree);
      const migrated = fileContents(tree);
      const second = await runProductionFromCompose(tree);

      assert.deepEqual(migrated, fresh);
      assert.deepEqual(first, {
        nextSteps: hasDatabase ? [bothRedirected] : [],
      });
      assert.deepEqual(second, { nextSteps: [] });
      assert.deepEqual(fileContents(tree), migrated);
    }),
  ),
);

test('the compose.yml of the fixture has the text of 0.8.844', async () => {
  const compose = generatedFile(
    await before({ bundler: 'esbuild', hasDatabase: true }),
    'compose.yml',
  );

  for (const text of Object.values(written)) assert.ok(compose.includes(text));
  assert.ok(compose.includes(`\${BACKEND_CONNECTION_STRING:-${url}}\n`));
  assert.doesNotMatch(compose, /logging|pull_policy|:-\$\{POSTGRES/);
});

test('each part that a person changed stays, the others move, and one next step has the keys', async () => {
  const tree = await before({ bundler: 'esbuild', hasDatabase: true });
  const edited = {
    'backend-build-off': `${written['backend-build-off']}    restart: always # ours\n`,
    database: `${written.database}    shm_size: 1gb\n`,
  };
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml')
      .replace(written['backend-build-off'], () => edited['backend-build-off'])
      .replace(written.database, () => edited.database),
  );

  const { nextSteps } = await runProductionFromCompose(tree);

  const compose = generatedFile(tree, 'compose.yml');
  for (const text of Object.values(edited)) assert.ok(compose.includes(text));
  assert.ok(!compose.includes(written['migrate-build']));
  assert.ok(!compose.includes(written['migrate-build-off']));
  const log = {
    driver: 'json-file',
    options: { 'max-size': '10m', 'max-file': '3' },
  };
  assert.deepEqual(nextSteps, [
    `${name}: database, backend-build-off in compose.yml are not as the generators wrote them, so nothing changed there. Production runs compose.yml and needs these keys. By hand: add them, and keep the keys that are your own: ${JSON.stringify(
      {
        database: { logging: log },
        'backend-build-off': {
          pull_policy: 'always',
          restart: 'unless-stopped',
          logging: log,
          environment: {
            CONNECTION_STRING: `\${BACKEND_CONNECTION_STRING:-${nested}}`,
          },
        },
      },
    )}`,
    bothRedirected,
  ]);
});

void test.each(
  [
    {
      service: 'backend',
      variable: 'BACKEND',
      own: `\${BACKEND_CONNECTION_STRING:-${url}}`,
      other: redirected(
        'migrate-build-off',
        'MIGRATE_IMAGE',
        'MIGRATE_CONNECTION_STRING',
      ),
    },
    {
      service: 'migrate',
      variable: 'MIGRATE',
      own: url,
      other: redirected(
        'backend-build-off',
        'BACKEND_IMAGE',
        'BACKEND_CONNECTION_STRING',
      ),
    },
  ],
  ({ service, variable, own, other }) =>
    test(`a URL that a person gave ${service}-build stays, its other part gets no URL, and one next step names both`, async () => {
      const tree = await before({ bundler: 'esbuild', hasDatabase: true });
      tree.write(
        'compose.yml',
        generatedFile(tree, 'compose.yml').replace(
          `      CONNECTION_STRING: ${own}\n`,
          (line) => line.replace('/acme', '/other'),
        ),
      );

      const { nextSteps } = await runProductionFromCompose(tree);

      const services = readComposeServices(tree);
      assert.partialDeepStrictEqual(services, {
        [`${service}-build`]: {
          environment: { CONNECTION_STRING: own.replace('/acme', '/other') },
        },
        [`${service}-build-off`]: { pull_policy: 'always' },
      });
      assert.doesNotMatch(
        JSON.stringify(services[`${service}-build-off`]),
        /@database/,
      );
      assert.deepEqual(
        nextSteps.toSorted(),
        [
          other,
          `${name}: The CONNECTION_STRING of ${service}-build in compose.yml is not as prisma wrote it, or has an anchor, so it stays, and ${service}-build-off, which runs ${variable}_IMAGE, gets no URL: give both parts the same CONNECTION_STRING, your own or \${${variable}_CONNECTION_STRING:-${nested}}.`,
        ].toSorted(),
      );
    }),
);

test('one URL of a person in both parts of the app stays, with no next step for it', async () => {
  const tree = await before({ bundler: 'esbuild', hasDatabase: true });
  const environment = '    environment:\n      CONNECTION_STRING: ours\n';
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml')
      .replace(`\${BACKEND_CONNECTION_STRING:-${url}}`, 'ours')
      .replace(
        written['backend-build-off'],
        (part) =>
          `${part}    pull_policy: always
    restart: unless-stopped
${logging}${environment}`,
      ),
  );

  const { nextSteps } = await runProductionFromCompose(tree);

  assert.deepEqual(nextSteps, [
    redirected(
      'migrate-build-off',
      'MIGRATE_IMAGE',
      'MIGRATE_CONNECTION_STRING',
    ),
  ]);
});

void test.each(
  [
    [
      'the URL',
      / CONNECTION_STRING:(?= \$\{BACKEND)/,
      '{ CONNECTION_STRING: *shared }',
    ],
    [
      'the environment',
      /\n {2}backend-build:\n(?: {4}.*\n)*? {4}environment:/,
      '*shared',
    ],
  ] as const,
  ([place, key, environment]) =>
    test(`an anchor of a person on ${place} of backend-build keeps the URL of the service that uses it, with a next step`, async () => {
      const tree = await before({ bundler: 'esbuild', hasDatabase: true });
      const own = `\${BACKEND_CONNECTION_STRING:-${url}}`;
      tree.write(
        'compose.yml',
        generatedFile(tree, 'compose.yml')
          .replace(key, (text) => `${text} &shared`)
          .replace(
            '\nvolumes:\n',
            () =>
              `\n  worker:\n    image: ours\n    environment: ${environment}\n\nvolumes:\n`,
          ),
      );

      const { nextSteps } = await runProductionFromCompose(tree);

      assert.partialDeepStrictEqual(readComposeServices(tree), {
        worker: { environment: { CONNECTION_STRING: own } },
        'backend-build': { environment: { CONNECTION_STRING: own } },
      });
      assert.equal(
        nextSteps.filter((step) =>
          step.includes('The CONNECTION_STRING of backend-build in'),
        ).length,
        1,
      );
    }),
);

test('a part of an image that a person deleted stays away, and one next step has it whole', async () => {
  const tree = await before({ bundler: 'esbuild', hasDatabase: false });
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      written['backend-build-off'],
      '',
    ),
  );
  const files = fileContents(tree);

  const { nextSteps } = await runProductionFromCompose(tree);

  assert.deepEqual(fileContents(tree), files);
  assert.equal(nextSteps.length, 1);
  assert.ok(
    nextSteps[0]?.includes(
      '{"backend-build-off":{"profiles":["backend-build-off"],"image":"${BACKEND_IMAGE:-acme-backend${BACKEND_WATCH:+-watch}}","pull_policy":"always","restart":"unless-stopped","logging":',
    ),
    nextSteps[0],
  );
});

void test.each(
  [
    [
      'that a person renamed',
      (compose: string) => compose.replace('\n  backend:\n', '\n  api:\n'),
    ],
    [
      'that node-app did not write',
      () =>
        'services:\n  backend:\n    image: ours\n  database:\n    image: mysql\n',
    ],
  ] as const,
  ([state, edit]) =>
    test(`a service of the app ${state} stays, with one next step`, async () => {
      const tree = await before({ bundler: 'esbuild', hasDatabase: false });
      tree.write('compose.yml', edit(generatedFile(tree, 'compose.yml')));
      const files = fileContents(tree);

      assert.deepEqual(await runProductionFromCompose(tree), {
        nextSteps: [
          `${name}: compose.yml has no service backend as node-app writes it for apps/backend, so production cannot run apps/backend from it: give the service that builds apps/backend/Dockerfile the name backend again, or give a service backend of your own another name and run @zukhruf/nx:node-app apps/backend.`,
        ],
      });

      assert.deepEqual(fileContents(tree), files);
    }),
);

void test.each(['services: [', undefined], (compose) =>
  test(`a workspace whose compose.yml is ${compose === undefined ? 'not there' : 'no YAML'} stays`, async () => {
    const tree = await before({ bundler: 'esbuild', hasDatabase: true });
    if (compose === undefined) tree.delete('compose.yml');
    else tree.write('compose.yml', compose);
    const files = fileContents(tree);

    assert.deepEqual(await runProductionFromCompose(tree), { nextSteps: [] });

    assert.deepEqual(fileContents(tree), files);
  }),
);
