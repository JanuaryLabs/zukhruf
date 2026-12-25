import assert from 'node:assert/strict';
import { join } from 'node:path';

import { type Tree, readJsonFile } from '@nx/devkit';
import { check } from 'prettier';
import { parse } from 'yaml';

import { test } from '@zukhruf/parameterized-test';

import { checkAndTestPath } from '../../generators/dokploy/files.ts';
import dokployGenerator from '../../generators/dokploy/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import addNxRemoteCache from './add-nx-remote-cache.ts';

const ciYml = '.github/workflows/ci.yml';

/** A workspace whose ci.yml has the text of today's check-and-test.yml of the dokploy generator. */
async function dokployWorkspace(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await dokployGenerator(tree, { api: 'apps/backend', owner: 'acme' });
  tree.rename(checkAndTestPath, ciYml);
  return tree;
}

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

test('a ci.yml that the dokploy generator wrote before the cache gets the ci.yml it writes now, and there is no next step', async () => {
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

  const { nextSteps } = addNxRemoteCache(tree);

  assert.equal(read(tree), read(today));
  assert.deepEqual(nextSteps, []);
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
    test(`a job that runs "${run}" ${wired ? 'gets' : 'does not get'} the cache, and nothing is nextSteps`, () => {
      const tree = workspace(oneJob(run));

      const { nextSteps } = addNxRemoteCache(tree);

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
      assert.deepEqual(nextSteps, []);
    }),
);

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

test('a job that runs Nx tasks without the setup-workspace of zukhruf stays as it was', () => {
  const text = `jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v6
      - run: npx nx affected -t test
`;
  const tree = workspace(text);

  const { nextSteps } = addNxRemoteCache(tree);

  assert.equal(read(tree), text);
  assert.deepEqual(nextSteps, []);
});

test('a job that names another environment stays as it was, and one next step names the job and the fix', () => {
  const text = `jobs:
  ci:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@v2
      - run: npx nx affected -t test
`;
  const tree = workspace(text);

  const { nextSteps } = addNxRemoteCache(tree);

  assert.equal(read(tree), text);
  assert.equal(nextSteps.length, 1);
  assert.match(nextSteps[0] ?? '', /job ci names another environment/);
  assert.match(nextSteps[0] ?? '', /nx-cache-token/);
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

test('a setup step whose inputs are an alias of a map with both cache inputs gets the environment, there is no next step, and a second run changes nothing', () => {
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

  const { nextSteps: firstSteps } = addNxRemoteCache(tree);
  const first = read(tree);
  const { nextSteps: secondSteps } = addNxRemoteCache(tree);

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
  assert.deepEqual([...firstSteps, ...secondSteps], []);
});

test('a second run writes nothing and gives no next step', () => {
  const tree = workspace(oneJob('npx nx affected -t test'));
  addNxRemoteCache(tree);
  const first = changes(tree);

  const { nextSteps } = addNxRemoteCache(tree);

  assert.deepEqual(changes(tree), first);
  assert.deepEqual(nextSteps, []);
});

test('a repo with no ci.yml gets no change', () => {
  const tree = generatorTree();
  const before = changes(tree);

  addNxRemoteCache(tree);

  assert.deepEqual(changes(tree), before);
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

const cacheEnvironment = `    # On a push to main, the read-write token of the shared Nx cache, which only
    # main may use. deployment: false reads its secret without a deployment record.
    environment:
      name: \${{ github.event_name == 'push' && 'nx-cache' || '' }}
      deployment: false
`;
const cacheServer =
  'nx-cache-server: ${{ vars.NX_SELF_HOSTED_REMOTE_CACHE_SERVER }}';
const cacheToken =
  'nx-cache-token: ${{ secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN }}';

test('a comment under an empty value keeps its indent, and the file gets only the lines of the cache', () => {
  const trigger = `on:
  push:
  workflow_dispatch:

# Every commit keeps its own run.
concurrency: \${{ github.sha }}

jobs:
  ci:
    runs-on:   ubuntu-latest # the smallest runner
`;
  const setup = `    # Two steps run beside the tasks.
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
`;
  const steps = `      - run: "npx nx affected -t test"
      - name: Wait for the checks
        wait-all:

      # CI hides the output of tasks that pass,
      # so this step prints it.
      - run: cat output.txt
`;
  const tree = workspace(trigger + setup + steps);

  const { nextSteps } = addNxRemoteCache(tree);

  assert.equal(
    read(tree),
    `${trigger}${cacheEnvironment}${setup}        with:
          ${cacheServer}
          ${cacheToken}
${steps}`,
  );
  assert.deepEqual(nextSteps, []);
});

void test.each(
  [
    {
      place: 'the list of runs-on',
      runsOn: `    runs-on:
      - self-hosted
      # - gpu
`,
      env: '',
    },
    {
      place: 'a list of runs-on at the column of its key',
      runsOn: `    runs-on:
    - self-hosted
      # - gpu
`,
      env: '',
    },
    {
      place: 'the env of the setup step',
      runsOn: '    runs-on: ubuntu-latest\n',
      env: `        env:
          CI: true

          # NODE_OPTIONS: --max-old-space-size=4096
          # NX_VERBOSE_LOGGING: true
`,
    },
  ],
  ({ place, runsOn, env }) =>
    test(`a comment at the end of ${place} stays there, above the lines of the cache`, () => {
      const top = `jobs:
  ci:
${runsOn}`;
      const setup = `    steps:
      - run: npx nx affected -t test
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
${env}`;
      const next = `
      # Shows the result.
      - run: cat output.txt
`;
      const tree = workspace(top + setup + next);

      const { nextSteps } = addNxRemoteCache(tree);

      assert.equal(
        read(tree),
        `${top}${cacheEnvironment}${setup}        with:
          ${cacheServer}
          ${cacheToken}
${next}`,
      );
      assert.deepEqual(nextSteps, []);
    }),
);

test('a comment on the last line of a file with no line break there stays in the env of the setup step', () => {
  const text = `jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - run: npx nx affected -t test
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        env:
          CI: true
          # NX_VERBOSE_LOGGING: true`;
  const tree = workspace(text);

  addNxRemoteCache(tree);

  assert.equal(
    read(tree),
    `${text.replace('    steps:', () => `${cacheEnvironment}    steps:`)}
        with:
          ${cacheServer}
          ${cacheToken}`,
  );
});

void test.each(
  [
    {
      list: 'a list of runs-on at the column of its key, then a blank line and a comment',
      runsOn: `    runs-on:
    - self-hosted
`,
      comment: '\n    # Two steps.\n',
    },
    {
      list: 'a list of runs-on deeper than its key, then a comment at the column of the key',
      runsOn: `    runs-on:
      - self-hosted
`,
      comment: '    # Two steps.\n',
    },
  ],
  ({ list, runsOn, comment }) =>
    test(`${list}, gets the lines of the cache directly below the list`, () => {
      const top = `jobs:
  ci:
${runsOn}`;
      const setup = `${comment}    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
`;
      const run = '      - run: npx nx affected -t test\n';
      const tree = workspace(top + setup + run);

      const { nextSteps } = addNxRemoteCache(tree);

      assert.equal(
        read(tree),
        `${top}${cacheEnvironment}${setup}        with:
          ${cacheServer}
          ${cacheToken}
${run}`,
      );
      assert.deepEqual(nextSteps, []);
    }),
);

test('two jobs get the cache, also when the second one reads the inputs of the first through an alias', () => {
  const tree = workspace(`jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with: &inputs
          node-version: lts

      # Lints.
      - run: npx nx affected -t lint
  test:
    runs-on:
      group: large
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with: *inputs
      - run: npx nx affected -t test`);

  const { nextSteps } = addNxRemoteCache(tree);

  assert.equal(
    read(tree),
    `jobs:
  lint:
    runs-on: ubuntu-latest
${cacheEnvironment}    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with: &inputs
          node-version: lts
          ${cacheServer}
          ${cacheToken}

      # Lints.
      - run: npx nx affected -t lint
  test:
    runs-on:
      group: large
${cacheEnvironment}    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with: *inputs
      - run: npx nx affected -t test`,
  );
  assert.deepEqual(nextSteps, []);
});

test('a setup step at the end of a file with no line break there gets the cache inputs', () => {
  const text = `jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - run: npx nx affected -t test
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main`;
  const tree = workspace(text);

  addNxRemoteCache(tree);

  assert.equal(
    read(tree),
    `${text.replace('    steps:', () => `${cacheEnvironment}    steps:`)}
        with:
          ${cacheServer}
          ${cacheToken}`,
  );
});

void test.each(
  [
    {
      shape: 'inputs in braces',
      step: '{ uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main, with: { node-version: lts } }',
      given: { 'node-version': 'lts' },
    },
    {
      shape: 'empty braces for its inputs',
      step: '{ uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main, with: {} }',
      given: {},
    },
    {
      shape: 'no inputs, and is in braces itself',
      step: '{ uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main }',
      given: {},
    },
  ],
  ({ shape, step, given }) =>
    test(`a setup step that has ${shape} gets the cache inputs, and a second run writes nothing`, () => {
      const tree = workspace(
        `jobs: { ci: { runs-on: ubuntu-latest, steps: [${step}, { run: npx nx affected -t test }] } }\n`,
      );

      addNxRemoteCache(tree);
      const first = read(tree) ?? '';
      const { nextSteps } = addNxRemoteCache(tree);

      assert.deepEqual(parse(first), {
        jobs: {
          ci: {
            'runs-on': 'ubuntu-latest',
            environment: {
              name: "${{ github.event_name == 'push' && 'nx-cache' || '' }}",
              deployment: false,
            },
            steps: [
              {
                uses: 'JanuaryLabs/zukhruf/.github/actions/setup-workspace@main',
                with: {
                  ...given,
                  'nx-cache-server':
                    '${{ vars.NX_SELF_HOSTED_REMOTE_CACHE_SERVER }}',
                  'nx-cache-token':
                    '${{ secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN }}',
                },
              },
              { run: 'npx nx affected -t test' },
            ],
          },
        },
      });
      assert.equal(read(tree), first);
      assert.deepEqual(nextSteps, []);
    }),
);

void test.each(
  [
    {
      shape: 'the anchor of a setup step stands on the line of its uses',
      text: oneJob('npx nx affected -t test').replace(
        '- uses',
        '- &setup uses',
      ),
    },
    {
      shape: 'a job without runs-on ends in its setup step',
      text: `jobs:
  ci:
    steps:
      - run: npx nx affected -t test
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
`,
    },
    {
      shape:
        'a job takes its runs-on from a merge key and ends in its setup step',
      text: `x-defaults: &defaults
  runs-on: ubuntu-latest
jobs:
  ci:
    <<: *defaults
    steps:
      - run: npx nx affected -t test
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
`,
    },
    {
      shape: 'runs-on is an explicit key',
      text: oneJob('npx nx affected -t test').replace(
        'runs-on: ubuntu-latest',
        '? runs-on\n    : ubuntu-latest',
      ),
    },
    {
      shape: 'the last input is a script that keeps the blank lines below it',
      text: oneJob('npx nx affected -t test').replace(
        '@main\n',
        '@main\n        with:\n          script: |+\n            x\n\n\n',
      ),
    },
    {
      shape:
        'a comment below the list of runs-on stands at the column of the list and of the next key',
      text: oneJob('npx nx affected -t test').replace(
        'runs-on: ubuntu-latest',
        'runs-on:\n    - self-hosted\n    # - gpu',
      ),
    },
    {
      shape: 'an alias has no anchor',
      text: oneJob('npx nx affected -t test').replace(
        '    steps:',
        '    env: *missing\n    steps:',
      ),
    },
    {
      shape: 'each of 16 anchors reads the one above it twice',
      text: `${oneJob('npx nx affected -t test')}
x-0: &x0 [a]
${Array.from({ length: 16 }, (_, index) => `x-${index + 1}: &x${index + 1} [*x${index}, *x${index}]\n`).join('')}`,
    },
  ],
  ({ shape, text }) =>
    test(`a ci.yml where ${shape} stays as it was, and one next step says what to add by hand`, () => {
      const tree = workspace(text);

      const { nextSteps } = addNxRemoteCache(tree);

      assert.equal(read(tree), text);
      assert.equal(nextSteps.length, 1);
      assert.match(
        nextSteps[0] ?? '',
        /ci\.yml: the lines of the Nx cache do not fit .*"deployment":false.*nx-cache-server.*nx-cache-token/,
      );
    }),
);

test('a ci.yml that uses one alias more than a hundred times gets the cache', () => {
  const tree = workspace(
    `x-value: &value a
x-values: [${Array.from({ length: 101 }, () => '*value').join(', ')}]
${oneJob('npx nx affected -t test')}`,
  );

  const { nextSteps } = addNxRemoteCache(tree);

  assert.match(read(tree) ?? '', /nx-cache-token/);
  assert.deepEqual(nextSteps, []);
});

test('a ci.yml that is indented by 4 spaces gets lines indented by 4 spaces, and still passes the check of prettier', async () => {
  const options = { parser: 'yaml', tabWidth: 4 };
  const trigger = `jobs:
    ci:
        runs-on: ubuntu-latest
`;
  const setup = `        steps:
            - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
`;
  const run = `            - run: npx nx affected -t test
`;
  assert.ok(await check(trigger + setup + run, options));
  const tree = workspace(trigger + setup + run);

  addNxRemoteCache(tree);

  const text = read(tree) ?? '';
  assert.equal(
    text,
    `${trigger}        # On a push to main, the read-write token of the shared Nx cache, which only
        # main may use. deployment: false reads its secret without a deployment record.
        environment:
            name: \${{ github.event_name == 'push' && 'nx-cache' || '' }}
            deployment: false
${setup}              with:
                  ${cacheServer}
                  ${cacheToken}
${run}`,
  );
  assert.ok(await check(text, options));
});

void test.each(
  [
    { end: 'ends in a line break', cut: 0 },
    { end: 'has no line break at its end', cut: 1 },
  ],
  ({ end, cut }) =>
    test(`a ci.yml with CRLF line ends that ${end} gets lines with CRLF`, () => {
      const lines = `jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - run: npx nx affected -t test
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
`;
      const wired = `${lines.replace('    steps:', () => `${cacheEnvironment}    steps:`)}        with:
          ${cacheServer}
          ${cacheToken}
`;
      const crlf = (text: string) =>
        text.slice(0, text.length - cut).replaceAll('\n', '\r\n');
      const tree = workspace(crlf(lines));

      addNxRemoteCache(tree);

      assert.equal(read(tree), crlf(wired));
    }),
);

void test.each(
  [
    { given: 'is empty', value: '' },
    { given: 'is a text', value: ' node-version' },
  ],
  ({ given, value }) =>
    test(`a job whose setup step has a with that ${given} stays as it was, and one next step names the job and the fix`, () => {
      const text = oneJob('npx nx affected -t test').replace(
        '@main\n',
        `@main\n        with:${value}\n`,
      );
      const tree = workspace(text);

      const { nextSteps } = addNxRemoteCache(tree);

      assert.equal(read(tree), text);
      assert.equal(nextSteps.length, 1);
      assert.match(
        nextSteps[0] ?? '',
        /job ci holds no inputs.*nx-cache-server.*nx-cache-token.*"deployment":false/,
      );
    }),
);

test('a ci.yml that is not valid YAML and never names setup-workspace stays as it was, with no next step', () => {
  const text = `jobs:
  ci:
    runs-on: ubuntu-latest
    runs-on: macos-latest
`;
  const tree = workspace(text);

  const { nextSteps } = addNxRemoteCache(tree);

  assert.equal(read(tree), text);
  assert.deepEqual(nextSteps, []);
});

test('a ci.yml that is not valid YAML stays as it was, and one next step says so', () => {
  const text = `${oneJob('npx nx affected -t test')}    steps: []\n`;
  const tree = workspace(text);

  const { nextSteps } = addNxRemoteCache(tree);

  assert.equal(read(tree), text);
  assert.equal(nextSteps.length, 1);
  assert.match(nextSteps[0] ?? '', /ci\.yml: the file is not valid YAML/);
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
