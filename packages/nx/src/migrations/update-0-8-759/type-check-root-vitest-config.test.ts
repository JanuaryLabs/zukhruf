import assert from 'node:assert/strict';
import { posix } from 'node:path';

import { type Tree, parseJson, updateJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import reactAppGenerator from '../../generators/react-app/generator.ts';
import {
  type GeneratedNxJson,
  type GeneratedTsconfig,
  readTsconfig,
} from '../../testing/generated-json.ts';
import {
  fileContents,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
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

test('a workspace of the release before ends as a fresh one, each file and the order of its references', async () => {
  const today = await workspaceToday();
  const tree = await workspaceBefore();
  assert.notDeepEqual(fileContents(tree), fileContents(today));

  const { nextSteps } = await typeCheckRootVitestConfig(tree);

  assert.deepEqual(fileContents(tree), fileContents(today));
  assert.deepEqual(nextSteps, []);
});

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

test('a tsconfig.scripts.json of other root files gets the file too, after them', async () => {
  const tree = await workspaceToday();
  updateJson(tree, 'tsconfig.scripts.json', (tsconfig: GeneratedTsconfig) => ({
    ...tsconfig,
    include: ['release.config.ts'],
  }));

  await typeCheckRootVitestConfig(tree);

  assert.deepEqual(readTsconfig(tree, 'tsconfig.scripts.json').include, [
    'release.config.ts',
    'vitest.config.mts',
  ]);
});

test('a workspace with no root Vitest config gets no tsconfig.scripts.json', async () => {
  const tree = await initializedTree();
  const before = fileContents(tree);

  await typeCheckRootVitestConfig(tree);

  assert.deepEqual(fileContents(tree), before);
});

test('a workspace with no root tsconfig.json gets a next step', async () => {
  const tree = await workspaceBefore();
  tree.delete('tsconfig.json');

  const { nextSteps } = await typeCheckRootVitestConfig(tree);

  assert.equal(tree.exists('tsconfig.scripts.json'), false);
  assert.match(nextSteps.join('\n'), /vitest\.config\.mts/);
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

const references = (path: string) =>
  JSON.stringify({ files: [], references: [{ path }] });

void test.each(
  [
    {
      how: 'an include of the folder',
      files: {
        'tsconfig.json': references('./tsconfig.scripts.json'),
        'tsconfig.scripts.json': '{ "include": ["."] }',
      },
    },
    {
      how: 'a reference of a reference',
      files: {
        'tsconfig.json': references('./tools'),
        'tools/tsconfig.json': references('./tsconfig.lib.json'),
        'tools/tsconfig.lib.json': '{ "include": ["../vitest.config.mts"] }',
      },
    },
    {
      how: 'an include that a tsconfig extends',
      files: {
        'tsconfig.json': references('./tsconfig.scripts.json'),
        'tsconfig.scripts.json': '{ "extends": "./tools/tsconfig.root.json" }',
        'tools/tsconfig.root.json': '{ "include": ["../*.mts"] }',
      },
    },
  ],
  ({ how, files }) =>
    test(`a workspace that includes the file through ${how} stays as it is`, async () => {
      const tree = await workspaceWith(files);
      const before = fileContents(tree);

      const { nextSteps } = await typeCheckRootVitestConfig(tree);

      assert.deepEqual(fileContents(tree), before);
      assert.deepEqual(nextSteps, []);
    }),
);

test('references that form a circle end', async () => {
  const tree = await workspaceWith({
    'tsconfig.json': references('./tools'),
    'tools/tsconfig.json': references('..'),
  });

  await typeCheckRootVitestConfig(tree);

  assert.deepEqual(readTsconfig(tree, 'tsconfig.scripts.json').include, [
    'vitest.config.mts',
  ]);
});

test('a file that the exclude of tsconfig.scripts.json names stays out, with a next step', async () => {
  const tree = await workspaceWith({
    'tsconfig.json': references('./tsconfig.scripts.json'),
    'tsconfig.scripts.json':
      '{ "include": ["*.mts"], "exclude": ["vitest.config.mts"] }',
  });
  const before = fileContents(tree);

  const { nextSteps } = await typeCheckRootVitestConfig(tree);

  assert.deepEqual(fileContents(tree), before);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps.join('\n'),
    /"exclude" of tsconfig\.scripts\.json names vitest\.config\.mts/,
  );
});

void test.each(
  [
    {
      how: 'its own exclude',
      files: {
        'tsconfig.json': '{ "files": [] }',
        'tsconfig.scripts.json':
          '{ "include": ["release.config.ts"], "exclude": ["*.mts"] }',
      },
    },
    {
      how: 'an exclude that it extends',
      files: {
        'tsconfig.json': '{ "files": [] }',
        'tools/tsconfig.root.json': '{ "exclude": ["../*.mts"] }',
        'tsconfig.scripts.json':
          '{ "extends": "./tools/tsconfig.root.json", "include": ["release.config.ts"] }',
      },
    },
  ],
  ({ how, files }) =>
    test(`the next step for a tsconfig.scripts.json with no reference that keeps the file out through ${how} names the reference too`, async () => {
      const tree = await workspaceWith(files);
      const before = fileContents(tree);

      const { nextSteps } = await typeCheckRootVitestConfig(tree);

      assert.deepEqual(fileContents(tree), before);
      assert.deepEqual(nextSteps, [
        'type-check-root-vitest-config: the "exclude" of tsconfig.scripts.json names vitest.config.mts (its own "exclude" or one that it extends), so no tsconfig includes it and the root lint cannot parse it; take it out of that "exclude", put it in the "include" of tsconfig.scripts.json, and put ./tsconfig.scripts.json in the "references" of tsconfig.json, which does not reach it (#8925, ADR 0022).',
      ]);
    }),
);

test('the next step for an excluded file names no reference when tsconfig.json has it', async () => {
  const tree = await workspaceWith({
    'tsconfig.json': references('./tsconfig.scripts.json'),
    'tsconfig.scripts.json':
      '{ "include": ["*.mts"], "exclude": ["vitest.config.mts"] }',
  });

  const { nextSteps } = await typeCheckRootVitestConfig(tree);

  assert.equal(nextSteps.length, 1);
  assert.doesNotMatch(nextSteps.join('\n'), /"references"/);
});

void test.each(
  [
    {
      how: 'a tsconfig.json with a merge conflict',
      broken: 'tsconfig.json',
      text: `{
  "files": [],
<<<<<<< HEAD
  "references": [{ "path": "./a" }]
=======
  "references": [{ "path": "./b" }]
>>>>>>> x
}
`,
    },
    {
      how: 'a tsconfig.json with single quotes',
      broken: 'tsconfig.json',
      text: "{\n  'files': [],\n  'references': [{ 'path': './a' }]\n}\n",
    },
    {
      how: 'a tsconfig.scripts.json with a missing comma',
      broken: 'tsconfig.scripts.json',
      text: '{\n  "extends": "./tsconfig.base.json"\n  "include": ["a.ts" "b.ts"]\n}\n',
    },
  ],
  ({ how, broken, text }) =>
    test(`a workspace with ${how} stays as it is, with a next step that names the file`, async () => {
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
    }),
);

// In a process of its own, whose temporary folder nothing else writes to.
test('a run that TypeScript ends with a throw leaves no temporary folder', async (t) => {
  await using temporary = await new TemporaryFiles().directory('zukhruf-nx-');
  const script = `import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createTreeWithEmptyWorkspace } from ${JSON.stringify(import.meta.resolve('@nx/devkit/testing'))};
import migrate from ${JSON.stringify(import.meta.resolve('./type-check-root-vitest-config.ts'))};

const tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
tree.write('nx.json', '{ "plugins": ["@zukhruf/nx/lint"] }');
tree.write('vitest.config.mts', 'export default {};');
tree.write('tsconfig.json', '{ "files": [], "references": [null] }');
const before = readdirSync(tmpdir());
const { reason } = (await Promise.allSettled([migrate(tree)]))[0];
const left = readdirSync(tmpdir()).filter((name) => !before.includes(name));
console.log(JSON.stringify({ thrown: String(reason), left }));
`;

  const run = await new Command(
    process.execPath,
    ['--conditions=@zukhruf/source', '--input-type=module', '--eval', script],
    {
      env: { ...process.env, TMPDIR: temporary.path },
      clock: globalThis,
    },
  ).run({ signal: t.signal });

  assert.equal(run.exitCode, 0, run.output);
  const { thrown, left } = parseJson<{ thrown: string; left: string[] }>(
    run.stdout,
  );
  assert.match(thrown, /^TypeError: .*reading 'path'/);
  assert.deepEqual(left, []);
});

test('a file that the exclude of another tsconfig names gets the root tsconfig.scripts.json', async () => {
  const tree = await workspaceWith({
    'tsconfig.json': references('./tsconfig.node.json'),
    'tsconfig.node.json':
      '{ "include": ["*.mts"], "exclude": ["vitest.config.mts"] }',
  });

  const { nextSteps } = await typeCheckRootVitestConfig(tree);

  assert.deepEqual(readTsconfig(tree, 'tsconfig.scripts.json').include, [
    'vitest.config.mts',
  ]);
  assert.deepEqual(nextSteps, []);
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

test('a tsconfig.scripts.json that lists the file and has no reference keeps its text and gets the reference', async () => {
  const scripts = '{ /* by hand */ "include": ["vitest.config.mts"], }';
  const tree = await workspaceWith({ 'tsconfig.scripts.json': scripts });

  await typeCheckRootVitestConfig(tree);

  assert.equal(tree.read('tsconfig.scripts.json', 'utf8'), scripts);
  assert.deepEqual(readTsconfig(tree, 'tsconfig.json').references[0], {
    path: './tsconfig.scripts.json',
  });
});

test('a tsconfig.scripts.json that extends its include keeps the files of that include', async () => {
  const tree = await workspaceWith({
    'tsconfig.scripts.json': '{ "extends": "./tools/tsconfig.root.json" }',
    'tools/tsconfig.root.json': '{ "include": ["../release.config.ts"] }',
  });

  await typeCheckRootVitestConfig(tree);

  const { include } = readTsconfig(tree, 'tsconfig.scripts.json');
  assert.deepEqual(
    include.map((path) => posix.normalize(path)),
    ['release.config.ts', 'vitest.config.mts'],
  );
});

test('a workspace that does not register @zukhruf/nx/lint stays as it is', async () => {
  const tree = await workspaceBefore();
  updateJson(tree, 'nx.json', (nxJson: GeneratedNxJson) => ({
    ...nxJson,
    plugins: nxJson.plugins.filter(
      (entry) =>
        (typeof entry === 'string' ? entry : entry.plugin) !==
        '@zukhruf/nx/lint',
    ),
  }));
  const before = fileContents(tree);

  const { nextSteps } = await typeCheckRootVitestConfig(tree);

  assert.deepEqual(fileContents(tree), before);
  assert.deepEqual(nextSteps, []);
});
