import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import sdkItGenerator from '../../generators/sdk-it/generator.ts';
import { readTsconfig } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import typeCheckConfigFiles from './type-check-config-files.ts';

interface Tsconfig {
  include?: string[];
  references?: { path: string }[];
}

/** The root block of init/files.ts up to 0.8.115. */
const rootBlock = `  // Files that no tsconfig includes get the default project of typed lint,
  // not a parse error. typescript-eslint refuses '**' here.
  {
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['*.config.ts', '.husky/*.ts'],
        },
      },
    },
  },
`;

/** The project block of node-app/files.ts and prisma/files.ts up to 0.8.115. */
const projectBlock = (projectRoot: string, file: string) =>
  `  // No tsconfig of the project includes ${file}, so typed lint gives
  // it the default project. The path is relative to the workspace root, the
  // tsconfigRootDir of @zukhruf/eslint. The block takes each .ts file, as the
  // root block does: one project service serves the process, with the options
  // of the first file it parses.
  {
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['${projectRoot}/${file}'],
        },
      },
    },
  },
`;

/** A backend and a db package, as today's generators write them. */
async function workspace(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, { directory: 'packages/db' });
  return tree;
}

function addBlock(tree: Tree, path: string, block: string): void {
  const text = tree.read(path, 'utf8') ?? '';
  assert.match(text, /\n\];\n$/, path);
  tree.write(path, text.replace(/\];\n$/, `${block}];\n`));
}

function dropReference(tree: Tree, path: string, reference: string): void {
  updateJson(tree, path, (tsconfig: Tsconfig) => ({
    ...tsconfig,
    references: tsconfig.references?.filter(({ path }) => path !== reference),
  }));
}

/** The same workspace as @zukhruf/nx 0.8.115 wrote it: allowDefaultProject blocks, no scripts tsconfigs, no hooks project. */
async function oldWorkspace(): Promise<Tree> {
  const tree = await workspace();
  addBlock(tree, 'eslint.config.mjs', rootBlock);
  addBlock(
    tree,
    'apps/backend/eslint.config.mjs',
    projectBlock('apps/backend', 'sdk-it.config.ts'),
  );
  addBlock(
    tree,
    'packages/db/eslint.config.mjs',
    projectBlock('packages/db', 'prisma.config.ts'),
  );
  for (const root of ['apps/backend', 'packages/db']) {
    tree.delete(`${root}/tsconfig.scripts.json`);
    dropReference(tree, `${root}/tsconfig.json`, './tsconfig.scripts.json');
  }
  tree.delete('.husky/project.json');
  tree.delete('.husky/tsconfig.json');
  dropReference(tree, 'tsconfig.json', './.husky');
  return tree;
}

test('a tsconfig.scripts.json written by hand stays, and the block of its project goes because it covers the file', async () => {
  const tree = await oldWorkspace();
  // Meddit's db package type-checks its scripts beside prisma.config.ts.
  const scripts = { include: ['prisma.config.ts', 'scripts/**/*.ts'] };
  tree.write('packages/db/tsconfig.scripts.json', JSON.stringify(scripts));
  updateJson(tree, 'packages/db/tsconfig.json', (tsconfig: Tsconfig) => ({
    ...tsconfig,
    references: [
      ...(tsconfig.references ?? []),
      { path: './tsconfig.scripts.json' },
    ],
  }));

  const { nextSteps } = await typeCheckConfigFiles(tree);

  assert.deepEqual(
    readTsconfig(tree, 'packages/db/tsconfig.scripts.json'),
    scripts,
  );
  assert.doesNotMatch(
    tree.read('packages/db/eslint.config.mjs', 'utf8') ?? '',
    /allowDefaultProject/,
  );
  assert.deepEqual(nextSteps, []);
});
