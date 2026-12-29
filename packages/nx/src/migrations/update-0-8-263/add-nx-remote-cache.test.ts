import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree } from '@nx/devkit';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import addNxRemoteCache from './add-nx-remote-cache.ts';

const ciYml = '.github/workflows/ci.yml';

/** A workspace whose ci.yml is `text`. */
function workspace(text: string): Tree {
  const tree = generatorTree();
  tree.write(ciYml, text);
  return tree;
}

const read = (tree: Tree) => tree.read(ciYml, 'utf-8');

/** A ci.yml whose one job sets up the workspace and runs `run`. */
const oneJob = (run: string) => `name: CI

on: push

jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
      - run: ${run}
`;

test('a setup step with inputs keeps them, and gets only the cache inputs it lacks', () => {
  const tree = workspace(`jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with:
          node-version: lts
          nx-cache-server: https://cache.example.com
      - run: npx nx affected -t test
`);

  addNxRemoteCache(tree);

  assert.match(
    read(tree) ?? '',
    / {8}with:\n {10}node-version: lts\n {10}nx-cache-server: https:\/\/cache\.example\.com\n {10}nx-cache-token: \$\{\{ secrets\.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN \}\}\n/,
  );
});

test('a setup step whose inputs are an alias stays as it was, and one next step names the job and the fix', () => {
  const text = `x-inputs: &inputs
  node-version: lts

jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with: *inputs
      - run: npx nx affected -t test
`;
  const tree = workspace(text);

  const { nextSteps } = addNxRemoteCache(tree);

  assert.equal(read(tree), text);
  assert.equal(nextSteps.length, 1);
  assert.match(nextSteps[0] ?? '', /inputs of job ci are an alias/);
  assert.match(
    nextSteps[0] ?? '',
    /nx-cache-server.*nx-cache-token.*"deployment":false/,
  );
});

test('a second run writes nothing and gives no next step', () => {
  const tree = workspace(oneJob('npx nx affected -t test'));
  addNxRemoteCache(tree);
  const first = changes(tree);

  const { nextSteps } = addNxRemoteCache(tree);

  assert.deepEqual(changes(tree), first);
  assert.deepEqual(nextSteps, []);
});

test('the comments of ci.yml stay', () => {
  const tree = workspace(`# The workflow's own comment.
name: CI

on: push

jobs:
  # Lints and tests what changed.
  ci:
    runs-on: ubuntu-latest # the smallest runner
    steps:
      # Installs the dependencies.
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main

      # Runs the affected tasks.
      - run: npx nx affected -t test
`);

  addNxRemoteCache(tree);

  const text = read(tree) ?? '';
  assert.match(text, /nx-cache-server/, 'the migration changed the file');
  const lost = [
    "# The workflow's own comment.\n",
    '  # Lints and tests what changed.\n  ci:\n',
    'runs-on: ubuntu-latest # the smallest runner\n',
    '      # Installs the dependencies.\n      - uses:',
    '      # Runs the affected tasks.\n      - run:',
  ].filter((comment) => !text.includes(comment));
  assert.deepEqual(lost, []);
});
