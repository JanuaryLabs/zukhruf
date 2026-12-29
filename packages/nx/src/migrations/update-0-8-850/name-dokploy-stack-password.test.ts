import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree } from '@nx/devkit';

import dokployGenerator from '../../generators/dokploy/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import nameDokployStackPassword from './name-dokploy-stack-password.ts';

const mainTf = 'infra/src/environments/production/main.tf';

const step = (files: string) =>
  `name-dokploy-stack-password: ${files}: the dokploy-stack module has no input database and writes no CONNECTION_STRING. Make three edits before the next deploy. (1) In main.tf, replace the argument database by postgres_password = true; the password in the state stays. (2) In the file that compose_file names, each service with \${CONNECTION_STRING} gets the URL itself: CONNECTION_STRING: postgresql://<user>:\${POSTGRES_PASSWORD}@<service>:5432/<database>. (3) Each service that has env_file: .env and reads CONNECTION_STRING gets the same line under environment. No plan reports a missing (3): the plan passes, and the deploy starts that service with no CONNECTION_STRING. Check it with docker compose config, which must show CONNECTION_STRING in each of them.`;

async function delivered(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await dokployGenerator(tree, {
    api: 'apps/backend',
    owner: 'acme',
    database: 'packages/db',
  });
  return tree;
}

/** The main.tf that dokploy wrote up to 0.8.847. */
const withDatabase = (tree: Tree) =>
  generatedFile(tree, mainTf).replace(
    '\n  postgres_password = true\n',
    '  database     = { role = "acme" }\n',
  );

test('a main.tf that passes database gets one next step, and no file changes', async () => {
  const tree = await delivered();
  const main = withDatabase(tree);
  assert.notEqual(main, generatedFile(tree, mainTf));
  tree.write(mainTf, main);
  const files = fileContents(tree);

  const result = nameDokployStackPassword(tree);

  assert.deepEqual(result, { nextSteps: [step(mainTf)] });
  assert.deepEqual(fileContents(tree), files);
});
