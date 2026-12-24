import assert from 'node:assert/strict';

import { type NxJsonConfiguration, readJson, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { changes, initializedTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import npmReleaseGenerator from './generator.ts';

test('a first run writes the release and CI workflows, the zizmor config, and nx.json extending the release config', async () => {
  const tree = await initializedTree();

  await npmReleaseGenerator(tree);

  assert.ok(tree.exists('.github/workflows/release.yml'));
  assert.ok(tree.exists('.github/workflows/check-and-test.yml'));
  assert.ok(tree.exists('.github/zizmor.yml'));
  assert.equal(
    readJson<NxJsonConfiguration>(tree, 'nx.json').extends,
    '@zukhruf/nx/release.json',
  );
});

test('the release workflow calls the four release actions of zukhruf at @main and leaves NX_PARALLEL to setup-workspace', async () => {
  const tree = await initializedTree();

  await npmReleaseGenerator(tree);

  const release = tree.read('.github/workflows/release.yml', 'utf-8') ?? '';
  for (const action of [
    'setup-workspace',
    'nx-release-version',
    'release-tag',
    'nx-release-publish',
  ]) {
    assert.match(
      release,
      new RegExp(
        `uses: JanuaryLabs/zukhruf/\\.github/actions/${action}@main\\n`,
      ),
    );
  }
  assert.doesNotMatch(release, /NX_PARALLEL/);
  assert.match(release, /token: \$\{\{ secrets\.NPM_ACCESS_TOKEN \}\}\n$/);
});

test('the CI workflow takes no release tag as its base and reads the shared Nx cache', async () => {
  const tree = await initializedTree();

  await npmReleaseGenerator(tree);

  const ci = tree.read('.github/workflows/check-and-test.yml', 'utf-8') ?? '';
  assert.match(
    ci,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/affected-range@main\n {8}with:\n {10}tested-tags: ''\n/,
  );
  assert.match(
    ci,
    /\n {2}check-and-test:\n {4}runs-on: ubuntu-latest\n(?: {4}#.*\n)* {4}environment:\n {6}name: \$\{\{ github\.event_name == 'push' && 'nx-cache' \|\| '' \}\}\n {6}deployment: false\n/,
  );
  assert.match(
    ci,
    /uses: JanuaryLabs\/zukhruf\/\.github\/actions\/setup-workspace@main\n {8}with:\n {10}nx-cache-server: \$\{\{ vars\.NX_SELF_HOSTED_REMOTE_CACHE_SERVER \}\}\n {10}nx-cache-token: \$\{\{ secrets\.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN \}\}\n/,
  );
});

test('the CI workflow checks what changed beside the checks of the whole tree, with no NODE_ENV, and leaves NX_PARALLEL to setup-workspace', async () => {
  const tree = await initializedTree();

  await npmReleaseGenerator(tree);

  const ci = tree.read('.github/workflows/check-and-test.yml', 'utf-8') ?? '';
  assert.match(ci, /^name: Check and test$/m);
  assert.match(
    ci,
    /run: npx nx sync:check[\s\S]*run: npx prettier --check \.[\s\S]*uses: zizmorcore\/zizmor-action@v0\.8\.1[\s\S]*run: npx nx "\$SELECTION" -t lint typecheck test build\n[\s\S]*wait-all:\n$/,
  );
  assert.doesNotMatch(ci, /NODE_ENV|npm_config_include|NX_PARALLEL/);
});

test('a CI run started by hand runs every project with no cached result, in a group of its own', async () => {
  const tree = await initializedTree();

  await npmReleaseGenerator(tree);

  const ci = tree.read('.github/workflows/check-and-test.yml', 'utf-8') ?? '';
  assert.match(ci, /^ {2}workflow_dispatch:$/m);
  assert.match(
    ci,
    /^ {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.event_name == 'workflow_dispatch' && github\.run_id \|\| github\.ref \}\}$/m,
  );
  assert.match(
    ci,
    /^ {2}SELECTION: \$\{\{ github\.event_name == 'workflow_dispatch' && 'run-many' \|\| 'affected' \}\}\n {2}NX_SKIP_NX_CACHE: \$\{\{ github\.event_name == 'workflow_dispatch' \}\}$/m,
  );
  assert.match(
    ci,
    /- name: Find what changed\n {8}if: env\.SELECTION == 'affected'\n {8}uses: JanuaryLabs\/zukhruf\/\.github\/actions\/affected-range@main\n/,
  );
  assert.match(ci, /run: npx nx "\$SELECTION" -t lint typecheck test build\n/);
});

test('a new zizmor config allows tags and @main and ignores no workflow', async () => {
  const tree = await initializedTree();

  await npmReleaseGenerator(tree);

  const zizmor = tree.read('.github/zizmor.yml', 'utf-8') ?? '';
  assert.match(
    zizmor,
    /unpinned-uses:\n {4}config:\n {6}policies:\n(?: {8}#.*\n)* {8}'\*': ref-pin\n$/,
  );
});

void test.each(
  [
    '.github/workflows/release.yml',
    '.github/workflows/check-and-test.yml',
    '.github/zizmor.yml',
  ],
  (path) =>
    test(`${path} that is there stays`, async () => {
      const tree = await initializedTree();
      tree.write(path, 'name: Mine\n');

      await npmReleaseGenerator(tree);

      assert.equal(tree.read(path, 'utf-8'), 'name: Mine\n');
    }),
);

test('a CI workflow that is there gets a warning that names tested-tags', async () => {
  const tree = await initializedTree();
  tree.write('.github/workflows/check-and-test.yml', 'name: Check and test\n');

  const logs = await captureLogs(() => npmReleaseGenerator(tree));

  assert.ok(
    logs.warn.some(([message]) =>
      /\.github\/workflows\/check-and-test\.yml[\s\S]*tested-tags: ''/.test(
        String(message),
      ),
    ),
  );
});

test('a second run changes nothing', async () => {
  const tree = await initializedTree();
  await npmReleaseGenerator(tree);
  const firstRun = changes(tree);

  await npmReleaseGenerator(tree);

  assert.deepEqual(changes(tree), firstRun);
});

test('a release key in nx.json stops the generator, naming the key', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => ({
    ...nxJson,
    release: { projects: ['*'] },
  }));

  await assert.rejects(
    npmReleaseGenerator(tree),
    /nx\.json has a "release" key/,
  );
});

test('an extends of another file in nx.json stops the generator, naming the key', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => ({
    ...nxJson,
    extends: 'nx/presets/npm.json',
  }));

  await assert.rejects(
    npmReleaseGenerator(tree),
    /nx\.json has "extends": "nx\/presets\/npm\.json"/,
  );
});
