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

void test.each(
  ['', '# Ours.\n', 'services:\n', 'services: ~\n', 'services: null\n'],
  (content) =>
    test(`compose.yml with ${JSON.stringify(content)} gets the service`, () => {
      const tree = generatorTree();
      tree.write('compose.yml', content);

      addComposeService(tree, cache);

      assert.match(
        generatedFile(tree, 'compose.yml'),
        /^services:\n {2}# .+\n {2}cache:\n {4}profiles:\n {6}- cache\n {4}image: redis:8\n$/m,
      );
    }),
);

void test.each(
  [
    {
      form: 'plain',
      before: 'redis:8 # the cache',
      after: 'redis:9 # the cache',
    },
    { form: 'double quotes', before: '"redis:8"', after: '"redis:9"' },
    { form: 'single quotes', before: "'redis:8'", after: "'redis:9'" },
    {
      form: 'a block',
      before: '>-\n      redis:8',
      after: '>-\n      redis:9',
    },
  ],
  ({ form, before, after }) =>
    test(`a value in ${form} that is replaced leaves each other byte of the file as it is`, () => {
      const tree = generatorTree();
      const compose = (image: string) =>
        `services:\n  # Mine.\n  cache:\n    image:   ${image}\n    command: [ redis-server,  --save, '' ]\n    healthcheck:\n      test:\n        redis-cli ping\n        && redis-cli get ready\n        || exit 1\n\n\n  other: {image: redis:8}\n`;
      tree.write('compose.yml', compose(before));

      replaceComposeValue(tree, ['cache', 'image'], 'redis:8', 'redis:9');

      assert.equal(generatedFile(tree, 'compose.yml'), compose(after));
    }),
);

test('a comment beside an empty services key stays', () => {
  const tree = generatorTree();
  tree.write('compose.yml', 'services: # ours\n');

  addComposeService(tree, cache);

  assert.match(
    generatedFile(tree, 'compose.yml'),
    /^services:\n {2}# ours\n {2}# @zukhruf.+\n {2}cache:\n/,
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

test('the values of the added service keep their types in YAML', () => {
  const tree = generatorTree();

  addComposeService(tree, {
    ...cache,
    definition: { init: true, environment: { PORT: 3000, ID: '3000' } },
  });

  assert.match(
    generatedFile(tree, 'compose.yml'),
    /^ {4}init: true\n {4}environment:\n {6}PORT: 3000\n {6}ID: "3000"\n$/m,
  );
});

void test.each(
  ['compose.yaml', 'docker-compose.yml', 'docker-compose.yaml'],
  (other) =>
    test(`a root ${other} stops the generator, and no second file is written`, () => {
      const tree = generatorTree();
      tree.write(other, 'services:\n  database: { image: postgres }\n');

      assert.throws(
        () => {
          addComposeService(tree, cache);
        },
        {
          message: `Docker Compose reads one file of the root, and ${other} is there. Rename it to compose.yml, then run @zukhruf/nx:node-app again.`,
        },
      );

      assert.equal(tree.exists('compose.yml'), false);
    }),
);

test('a compose.yaml beside compose.yml stops the generator, which says to keep one', () => {
  const tree = generatorTree();
  const own = 'services:\n  database: { image: postgres }\n';
  tree.write('compose.yaml', own);
  tree.write('compose.yml', own);

  assert.throws(
    () => {
      addComposeService(tree, cache);
    },
    {
      message:
        'Docker Compose reads one file of the root, and compose.yaml is there beside compose.yml. Move what you need of it into compose.yml and delete it, then run @zukhruf/nx:node-app again.',
    },
  );

  assert.equal(generatedFile(tree, 'compose.yml'), own);
});

const services = 'services:\n  web: { image: x }\n';
void test.each(
  [
    [`${services}---\n${services}`, 'it has 2 YAML documents'],
    [
      'x-services: &all { web: { image: x } }\nservices: *all\n',
      'its services are an alias',
    ],
    [
      'x-stack: &stack { services: { web: { image: x } } }\n<<: *stack\n',
      'its services come from a merge key',
    ],
    ['services: []\n', 'its services are no map'],
    ['- services\n', 'it is no map'],
  ] as const,
  ([content, cause]) =>
    test(`a compose.yml that cannot be edited because ${cause} stops the generator, and stays`, () => {
      const tree = generatorTree();
      tree.write('compose.yml', content);

      assert.throws(
        () => {
          addComposeService(tree, cache);
        },
        {
          message: `compose.yml cannot get the service cache, because ${cause}. Add the service by hand.`,
        },
      );

      assert.equal(generatedFile(tree, 'compose.yml'), content);
    }),
);

void test.each(
  [
    `x-services: &all { cache: { image: ours } }\nservices:\n  <<: *all\n  web: { image: x }\n`,
    `x-services: &all { cache: { image: ours } }\nservices: *all\n`,
    `${services}---\nservices:\n  cache: { image: ours }\n`,
  ],
  (content) =>
    test(`a service of that name stays in ${JSON.stringify(content)}`, () => {
      const tree = generatorTree();
      tree.write('compose.yml', content);

      addComposeService(tree, cache);

      assert.equal(generatedFile(tree, 'compose.yml'), content);
    }),
);

void test.each(
  [
    'services:\n  cache: &own\n    environment:\n      A: 1\n  other: *own\n',
    'services:\n  cache:\n    environment: &own\n      A: 1\n  other:\n    environment: *own\n',
    'services: &own\n  cache:\n    environment:\n      A: 1\nx-other: *own\n',
  ],
  (own) =>
    test(`a map that an anchor shares gets no key, and one that has each key is as asked: ${JSON.stringify(own)}`, () => {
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
    }),
);

test('a service that is there stays, byte for byte', () => {
  const tree = generatorTree();
  const own = 'services:\n    cache:   # ours\n        image: "valkey:9"\n';
  tree.write('compose.yml', own);

  addComposeService(tree, cache);

  assert.equal(generatedFile(tree, 'compose.yml'), own);
});
