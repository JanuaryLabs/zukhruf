import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import reactAppGenerator from '../../generators/react-app/generator.ts';
import { type GeneratedTsconfig } from '../../testing/generated-json.ts';
import { fileContents, generatorTree } from '../../testing/generator-tree.ts';
import typeCheckRootVitestConfig from './type-check-root-vitest-config.ts';

/** A workspace as init and react-app write it today. */
async function workspaceToday(): Promise<Tree> {
  const tree = generatorTree();
  await reactAppGenerator(tree, { directory: 'apps/web' });
  return tree;
}

/** The same workspace as the release before wrote it: vitest.config.mts in no tsconfig. */
async function workspaceBefore(): Promise<Tree> {
  const tree = await workspaceToday();
  tree.delete('tsconfig.scripts.json');
  updateJson(tree, 'tsconfig.json', (tsconfig: GeneratedTsconfig) => ({
    ...tsconfig,
    references: tsconfig.references.filter(
      ({ path }) => path !== './tsconfig.scripts.json',
    ),
  }));
  return tree;
}

test('a second run changes nothing', async () => {
  const tree = await workspaceBefore();
  await typeCheckRootVitestConfig(tree);
  const once = fileContents(tree);

  await typeCheckRootVitestConfig(tree);

  assert.deepEqual(fileContents(tree), once);
});

test('a tsconfig.scripts.json written by hand that includes the file stays as it is', async () => {
  const tree = await workspaceToday();
  const byHand = `${JSON.stringify({
    extends: './tsconfig.base.json',
    compilerOptions: { rootDir: '.', outDir: 'out-tsc/scripts' },
    include: ['vitest.config.mts'],
  })}\n`;
  tree.write('tsconfig.scripts.json', byHand);
  const before = tree.read('tsconfig.json', 'utf8');

  await typeCheckRootVitestConfig(tree);

  assert.deepEqual(
    JSON.parse(tree.read('tsconfig.scripts.json', 'utf8') ?? ''),
    JSON.parse(byHand),
  );
  assert.equal(tree.read('tsconfig.json', 'utf8'), before);
});

/** The workspace of the release before, with these texts in place of the files. */
async function workspaceWith(
  files: Partial<Record<string, string>>,
): Promise<Tree> {
  const tree = await workspaceBefore();
  for (const [path, content] of Object.entries(files)) {
    if (content !== undefined) tree.write(path, content);
  }
  return tree;
}

test('a workspace with a tsconfig.json with a merge conflict stays as it is, with a next step that names the file', async () => {
  const broken = 'tsconfig.json';
  const text = `{
  "files": [],
<<<<<<< HEAD
  "references": [{ "path": "./a" }]
=======
  "references": [{ "path": "./b" }]
>>>>>>> x
}
`;
  const tree = await workspaceWith({ [broken]: text });
  const tsconfigs = () =>
    ['tsconfig.json', 'tsconfig.scripts.json'].map((path) =>
      tree.read(path, 'utf8'),
    );
  const before = tsconfigs();

  const { nextSteps } = await typeCheckRootVitestConfig(tree);

  assert.deepEqual(tsconfigs(), before);
  assert.equal(nextSteps.length, 1);
  assert.ok(
    nextSteps[0]?.startsWith(
      `type-check-root-vitest-config: TypeScript finds a syntax error in ${broken} (`,
    ),
    nextSteps[0],
  );
});

test('the edited tsconfigs keep their comments and trailing commas', async () => {
  const tree = await workspaceWith({
    'tsconfig.json': `{
  // the solution
  "files": [],
  "references": [
    { "path": "./.husky" },
    /* the web */ { "path": "./apps/web" },
  ],
}
`,
    'tsconfig.scripts.json': `{
  // the release
  "extends": "./tsconfig.base.json",
  "include": [
    "release.config.ts",
  ],
}
`,
  });

  await typeCheckRootVitestConfig(tree);

  assert.equal(
    tree.read('tsconfig.json', 'utf8'),
    `{
  // the solution
  "files": [],
  "references": [
    {
      "path": "./tsconfig.scripts.json"
    },
    { "path": "./.husky" },
    /* the web */ { "path": "./apps/web" },
  ],
}
`,
  );
  assert.equal(
    tree.read('tsconfig.scripts.json', 'utf8'),
    `{
  // the release
  "extends": "./tsconfig.base.json",
  "include": [
    "release.config.ts",
    "vitest.config.mts",
  ],
}
`,
  );
});
