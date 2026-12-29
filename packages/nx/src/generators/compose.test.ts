import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { generatedFile, generatorTree } from '../testing/generator-tree.ts';
import authGenerator from './auth/generator.ts';
import {
  addComposeService,
  addToComposeServices,
  moveComposeService,
  replaceComposeValue,
} from './compose.ts';
import dokployGenerator from './dokploy/generator.ts';
import nodeAppGenerator from './node-app/generator.ts';
import prismaGenerator from './prisma/generator.ts';

const cache = {
  name: 'cache',
  generator: 'node-app',
  definition: { image: 'redis:8' },
};

test('a required variable that a person gave a service stays when the service moves', () => {
  const tree = generatorTree();
  tree.write(
    'compose.yml',
    'services:\n  cache:\n    profiles:\n      - cache\n    image: redis:8\n    environment:\n      API_KEY: ${API_KEY:?set it}\n',
  );
  const definition = {
    image: 'redis:8',
    environment: { API_KEY: '${API_KEY:?set it}' },
  };

  const isMoved = moveComposeService(
    tree,
    { name: 'cache', definition: { ...definition, restart: 'always' } },
    { definition },
  );

  assert.equal(isMoved, true);
  assert.equal(
    generatedFile(tree, 'compose.yml'),
    'services:\n  cache:\n    profiles:\n      - cache\n    image: redis:8\n    environment:\n      API_KEY: ${API_KEY:?set it}\n    restart: always\n',
  );
});

test('the generated compose.yml has no required variable, which fails the whole file while the profile of its service is off', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(tree, { backend: 'apps/backend', db: 'packages/db' });
  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    name: 'acme',
    database: 'packages/db',
  });

  assert.doesNotMatch(generatedFile(tree, 'compose.yml'), /(?<!\$)\$\{\w+:?\?/);
});

test('compose.yml with "services:\\n" gets the service', () => {
  const tree = generatorTree();
  tree.write('compose.yml', 'services:\n');

  addComposeService(tree, cache);

  assert.match(
    generatedFile(tree, 'compose.yml'),
    /^services:\n {2}# .+\n {2}cache:\n {4}profiles:\n {6}- cache\n {4}image: redis:8\n$/m,
  );
});

test('a value in a block that is replaced leaves each other byte of the file as it is', () => {
  const tree = generatorTree();
  const compose = (image: string) =>
    `services:\n  # Mine.\n  cache:\n    image:   ${image}\n    command: [ redis-server,  --save, '' ]\n    healthcheck:\n      test:\n        redis-cli ping\n        && redis-cli get ready\n        || exit 1\n\n\n  other: {image: redis:8}\n`;
  tree.write('compose.yml', compose('>-\n      redis:8'));

  replaceComposeValue(tree, ['cache', 'image'], 'redis:8', 'redis:9');

  assert.equal(
    generatedFile(tree, 'compose.yml'),
    compose('>-\n      redis:9'),
  );
});

test('a compose.yml that is not valid YAML stops the generator, and stays', () => {
  const tree = generatorTree();
  const broken = 'services:\n  cache: [\n';
  tree.write('compose.yml', broken);

  assert.throws(() => {
    addComposeService(tree, cache);
  }, /^Error: compose\.yml is not valid YAML: /);

  assert.equal(generatedFile(tree, 'compose.yml'), broken);
});

test('each value, tag, alias and comment that a person wrote stays as written', () => {
  const tree = generatorTree();
  const own = `x-base: &base
  restart: always
services:
  web:
    <<: [*base]
    image: x
    cpus: 0.50
    init: yes
    ports: !reset []
    command: !reset null
    environment: !override
      GUILD_ID: 123456789012345678 # Discord's
      ZERO_PADDED: 0123
      SCIENTIFIC: 1e3
      HEX: 0x1F
      PLUS: +5
      YES: true
      QUOTED: "true"
      SINGLE: '0440'
      TILDE: ~
      NULL: null
      EMPTY:
      "<<": quoted
    secrets:
      - source: key
        mode: 0440
`;
  tree.write('compose.yml', own);

  addComposeService(tree, cache);

  assert.ok(generatedFile(tree, 'compose.yml').startsWith(`${own}\n  # `));
});

test('a root docker-compose.yml stops the generator, and no second file is written', () => {
  const tree = generatorTree();
  tree.write(
    'docker-compose.yml',
    'services:\n  database: { image: postgres }\n',
  );

  assert.throws(
    () => {
      addComposeService(tree, cache);
    },
    {
      message:
        'Docker Compose reads one file of the root, and docker-compose.yml is there. Rename it to compose.yml, then run @zukhruf/nx:node-app again.',
    },
  );

  assert.equal(tree.exists('compose.yml'), false);
});

test('a compose.yml that cannot be edited because its services are an alias stops the generator, and stays', () => {
  const content = 'x-services: &all { web: { image: x } }\nservices: *all\n';
  const tree = generatorTree();
  tree.write('compose.yml', content);

  assert.throws(
    () => {
      addComposeService(tree, cache);
    },
    {
      message:
        'compose.yml cannot get the service cache, because its services are an alias. Add the service by hand.',
    },
  );

  assert.equal(generatedFile(tree, 'compose.yml'), content);
});

test('a service of that name stays in "x-services: &all { cache: { image: ours } }\\nservices:\\n  <<: *all\\n  web: { image: x }\\n"', () => {
  const content =
    'x-services: &all { cache: { image: ours } }\nservices:\n  <<: *all\n  web: { image: x }\n';
  const tree = generatorTree();
  tree.write('compose.yml', content);

  addComposeService(tree, cache);

  assert.equal(generatedFile(tree, 'compose.yml'), content);
});

test('a map that an anchor shares gets no key, and one that has each key is as asked: "services:\\n  cache: &own\\n    environment:\\n      A: 1\\n  other: *own\\n"', () => {
  const own =
    'services:\n  cache: &own\n    environment:\n      A: 1\n  other: *own\n';
  const tree = generatorTree();
  tree.write('compose.yml', own);

  const isAdded = addToComposeServices(tree, {
    cache: { environment: { B: '2' } },
  });
  const isThere = addToComposeServices(tree, {
    cache: { environment: { A: '2' } },
  });

  assert.equal(isAdded, false);
  assert.equal(isThere, true);
  assert.equal(generatedFile(tree, 'compose.yml'), own);
});
