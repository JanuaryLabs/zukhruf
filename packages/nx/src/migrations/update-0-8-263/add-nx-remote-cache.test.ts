import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { join } from 'node:path';

import { type Tree, logger, readJsonFile } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import dokployGenerator from '../../generators/dokploy/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import addNxRemoteCache from './add-nx-remote-cache.ts';

const ciYml = '.github/workflows/ci.yml';

/** A workspace with the ci.yml that today's dokploy generator writes. */
async function dokployWorkspace(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
  return tree;
}

/** A workspace whose ci.yml is `text`. */
function workspace(text: string): Tree {
  const tree = generatorTree();
  tree.write(ciYml, text);
  return tree;
}

const read = (tree: Tree) => tree.read(ciYml, 'utf-8');

function warnings(calls: { arguments: unknown[] }[]): string[] {
  return calls.map(({ arguments: [line] }) => String(line));
}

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

test('a ci.yml that the dokploy generator wrote before the cache gets the ci.yml it writes now, and nothing is logged', async (t) => {
  const today = await dokployWorkspace();
  const tree = await dokployWorkspace();
  const before = (read(today) ?? '')
    .replace(
      `    # On a push to main, the read-write token of the shared Nx cache, which only
    # main may use. deployment: false reads its secret without a deployment record.
    environment:
      name: \${{ github.event_name == 'push' && 'nx-cache' || '' }}
      deployment: false
`,
      '',
    )
    .replace(
      `        with:
          nx-cache-server: \${{ vars.NX_SELF_HOSTED_REMOTE_CACHE_SERVER }}
          nx-cache-token: \${{ secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN }}
`,
      '',
    );
  assert.doesNotMatch(before, /nx-cache/, 'the old ci.yml has no cache wiring');
  tree.write(ciYml, before);
  const warn = t.mock.method(logger, 'warn', () => {});

  await addNxRemoteCache(tree);

  assert.equal(read(tree), read(today));
  assert.deepEqual(warnings(warn.mock.calls), []);
});

void test.each(
  [
    { run: 'npx nx affected -t lint test', wired: true },
    { run: 'npx nx run-many --targets=build', wired: true },
    { run: 'npx nx run-many --target build', wired: true },
    { run: 'npx nx run copy-check:check', wired: true },
    { run: 'npx nx show projects --affected --json=false', wired: false },
    { run: 'npx nx sync:check', wired: false },
    {
      run: 'npx nx affected -t test --graph=stdout | node split.ts',
      wired: false,
    },
  ],
  ({ run, wired }) =>
    test(`a job that runs "${run}" ${wired ? 'gets' : 'does not get'} the cache, and nothing is logged`, async (t) => {
      const tree = workspace(oneJob(run));
      const warn = t.mock.method(logger, 'warn', () => {});

      await addNxRemoteCache(tree);

      const text = read(tree) ?? '';
      assert.equal(/environment:/.test(text), wired);
      assert.equal(
        /nx-cache-server: \$\{\{ vars\.NX_SELF_HOSTED_REMOTE_CACHE_SERVER \}\}/.test(
          text,
        ),
        wired,
      );
      assert.equal(
        /nx-cache-token: \$\{\{ secrets\.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN \}\}/.test(
          text,
        ),
        wired,
      );
      if (!wired) assert.equal(text, oneJob(run));
      assert.deepEqual(warnings(warn.mock.calls), []);
    }),
);

test('a setup step with inputs keeps them, and gets only the cache inputs it lacks', async () => {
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

  await addNxRemoteCache(tree);

  assert.match(
    read(tree) ?? '',
    / {8}with:\n {10}node-version: lts\n {10}nx-cache-server: https:\/\/cache\.example\.com\n {10}nx-cache-token: \$\{\{ secrets\.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN \}\}\n/,
  );
});

test('a job that runs Nx tasks without the setup-workspace of zukhruf stays as it was', async (t) => {
  const text = `jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v6
      - run: npx nx affected -t test
`;
  const tree = workspace(text);
  const warn = t.mock.method(logger, 'warn', () => {});

  await addNxRemoteCache(tree);

  assert.equal(read(tree), text);
  assert.deepEqual(warnings(warn.mock.calls), []);
});

test('a job that names another environment stays as it was, and one log names the job and the fix', async (t) => {
  const text = `jobs:
  ci:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@v2
      - run: npx nx affected -t test
`;
  const tree = workspace(text);
  const warn = t.mock.method(logger, 'warn', () => {});

  await addNxRemoteCache(tree);

  assert.equal(read(tree), text);
  const logged = warnings(warn.mock.calls);
  assert.equal(logged.length, 1);
  assert.match(logged[0] ?? '', /job ci names another environment/);
  assert.match(logged[0] ?? '', /nx-cache-token/);
});

test('a setup step whose inputs are an alias stays as it was, and one log names the job and the fix', async (t) => {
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
  const warn = t.mock.method(logger, 'warn', () => {});

  await addNxRemoteCache(tree);

  assert.equal(read(tree), text);
  const logged = warnings(warn.mock.calls);
  assert.equal(logged.length, 1);
  assert.match(logged[0] ?? '', /inputs of job ci are an alias/);
  assert.match(logged[0] ?? '', /nx-cache-server/);
});

test('a setup step whose inputs are an alias of a map with both cache inputs gets the environment, nothing is logged, and a second run changes nothing', async (t) => {
  const tree = workspace(`x-inputs: &inputs
  nx-cache-server: \${{ vars.NX_SELF_HOSTED_REMOTE_CACHE_SERVER }}
  nx-cache-token: \${{ secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN }}

jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with: *inputs
      - run: npx nx affected -t test
`);
  const warn = t.mock.method(logger, 'warn', () => {});

  await addNxRemoteCache(tree);
  const first = read(tree);
  await addNxRemoteCache(tree);

  assert.equal(
    first,
    `x-inputs: &inputs
  nx-cache-server: \${{ vars.NX_SELF_HOSTED_REMOTE_CACHE_SERVER }}
  nx-cache-token: \${{ secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN }}

jobs:
  ci:
    runs-on: ubuntu-latest
    # On a push to main, the read-write token of the shared Nx cache, which only
    # main may use. deployment: false reads its secret without a deployment record.
    environment:
      name: \${{ github.event_name == 'push' && 'nx-cache' || '' }}
      deployment: false
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with: *inputs
      - run: npx nx affected -t test
`,
  );
  assert.equal(read(tree), first);
  assert.deepEqual(warnings(warn.mock.calls), []);
});

test('a second run writes and logs nothing', async (t) => {
  const tree = workspace(oneJob('npx nx affected -t test'));
  await addNxRemoteCache(tree);
  const first = changes(tree);
  const warn = t.mock.method(logger, 'warn', () => {});

  await addNxRemoteCache(tree);

  assert.deepEqual(changes(tree), first);
  assert.deepEqual(warnings(warn.mock.calls), []);
});

test('a repo with no ci.yml gets no change', async () => {
  const tree = generatorTree();
  const before = changes(tree);

  await addNxRemoteCache(tree);

  assert.deepEqual(changes(tree), before);
});

test('the comments of ci.yml stay', async () => {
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

  await addNxRemoteCache(tree);

  const text = read(tree) ?? '';
  assert.match(text, /nx-cache-server/, 'the migration changed the file');
  for (const comment of [
    "# The workflow's own comment.\n",
    '  # Lints and tests what changed.\n  ci:\n',
    'runs-on: ubuntu-latest # the smallest runner\n',
    '      # Installs the dependencies.\n      - uses:',
    '      # Runs the affected tasks.\n      - run:',
  ]) {
    assert.ok(
      text.includes(comment),
      `ci.yml keeps ${JSON.stringify(comment)}`,
    );
  }
});

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['add-nx-remote-cache']?.implementation,
    './dist/migrations/update-0-8-263/add-nx-remote-cache.js',
  );
});
