import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import { readComposeServices } from '../../generators/compose.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import { generatedFile, generatorTree } from '../../testing/generator-tree.ts';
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
  assert.ok(compose.includes(edited['backend-build-off']));
  assert.ok(compose.includes(edited.database));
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

test('a URL that a person gave backend-build stays, its other part gets no URL, and one next step names both', async () => {
  const service = 'backend';
  const variable = 'BACKEND';
  const own = `\${BACKEND_CONNECTION_STRING:-${url}}`;
  const other = redirected(
    'migrate-build-off',
    'MIGRATE_IMAGE',
    'MIGRATE_CONNECTION_STRING',
  );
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
});
