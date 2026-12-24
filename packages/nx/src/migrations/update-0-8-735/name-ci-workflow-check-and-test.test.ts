import assert from 'node:assert/strict';

import { type Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import nameCiWorkflowCheckAndTest from './name-ci-workflow-check-and-test.ts';

const oldPath = '.github/workflows/ci.yml';
const newPath = '.github/workflows/check-and-test.yml';
const deployPath = '.github/workflows/deploy.yml';

const ci = `name: CI

on: push

jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
`;

/** The ci.yml of ezzabuzaid/capricious on 2026-12-24. */
const capriciousCi = `name: CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]
  # A run started by hand is a full run (zukhruf's root ADR 0015): every
  # project, not what changed, and no result from the Nx cache, so each task
  # runs.
  workflow_dispatch:

# CI reports on main and gates nothing: release.yml releases each push without
# waiting for it (zukhruf's root ADR 0007). On main a push never cancels the
# run in progress, because pushes come faster than a run ends, and a run that
# is always cancelled never says whether main is green. The pushes that arrive
# meanwhile wait as one pending run: the default queue holds a single pending
# run, and a newer push replaces it. Each push holds the code of the pushes
# before it, and affected-range starts at the last green run, so the next run
# checks every commit it skipped. A release tag can be on a commit that CI has
# not checked yet, so no tag moves that base (tested-tags: ''). On a pull
# request a new push cancels the run in progress. A full run is a group of its
# own, so it never waits behind a push run or replaces one.
concurrency:
  group: \${{ github.workflow }}-\${{ github.event_name == 'workflow_dispatch' && github.run_id || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

permissions:
  # affected-range reads this workflow's runs to find the last green commit.
  actions: read
  contents: read

# Nx runs as many tasks at once as the runner has processors (#6729): every
# nx call here reads NX_PARALLEL, which wins over nx.json.
#
# A full run gives the nx call run-many in place of affected, and Nx reads
# NX_SKIP_NX_CACHE only when it is 'true'.
env:
  NX_PARALLEL: 100%
  SELECTION: \${{ github.event_name == 'workflow_dispatch' && 'run-many' || 'affected' }}
  NX_SKIP_NX_CACHE: \${{ github.event_name == 'workflow_dispatch' }}

jobs:
  ci:
    runs-on: ubuntu-latest
    # On a push to main, the read-write token of the shared Nx cache, which only
    # main may use. deployment: false reads its secret without a deployment record.
    environment:
      name: \${{ github.event_name == 'push' && 'nx-cache' || '' }}
      deployment: false
    steps:
      - name: Checkout
        uses: actions/checkout@v7
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Set up the workspace
        uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with:
          nx-cache-server: \${{ vars.NX_SELF_HOSTED_REMOTE_CACHE_SERVER }}
          nx-cache-token: \${{ secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN }}

      # The release tags each push, also one that CI has not checked yet, so a
      # release tag is no base: the base is the last green run only. A full
      # run needs no base.
      - name: Find what changed
        if: env.SELECTION == 'affected'
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''

      # The checks of the whole tree run beside the affected targets.
      - name: Check Nx workspace sync
        background: true
        run: npx nx sync:check

      - name: Check formatting
        background: true
        run: npx prettier --check .

      - name: Audit the workflows
        background: true
        uses: zizmorcore/zizmor-action@v0.8.1
        with:
          advanced-security: false
          annotations: true

      - name: Lint, type check, test and build what changed
        run: npx nx "$SELECTION" -t lint typecheck test build

      # SciFact reads mteb/scifact through the hf CLI (\`hf download\` of a
      # pinned commit, then DirFileSystem; #9028), which the Hub reads need
      # since @zukhruf/fs deleted HfFileSystem (fs ADR 0018).
      - name: Install the Hugging Face CLI
        run: pipx install 'huggingface_hub>=2.7.0'

      # SciFact commits its lock, and a commit that changes the code or the
      # packages a stage reaches without refreshing it must turn CI red (#8549).
      # scifact:refresh builds the bin and runs repro with no stage, the same
      # target the pre-commit hook runs. The built bin's lock fingerprints dist,
      # so the bin is built on every run, also when cli did not change; the Nx
      # cache serves an unchanged build. Scores, verdicts and pages are git-ignored, so on a fresh
      # checkout repro with no stage rebuilds those outputs, as dvc repro does
      # (#8280), and runs a stage of the committed lock only when it is stale.
      # A judge stage runs only when it would send 0 requests (#8387); one with
      # pending requests is held, never sent, so the step needs no provider key
      # and gets none. mteb/scifact downloads from the Hugging Face Hub without
      # a token. A stale run stage reruns here and rewrites the lock and its
      # records, so git diff fails the step and shows what the commit left
      # stale.
      - name: Check SciFact's lock
        run: |
          npx nx run scifact:refresh
          npx capricious plan --check --root apps/scifact
          git diff --exit-code -- apps/scifact

      - name: Wait for the checks of the whole tree
        wait-all:
`;

/** A workspace that holds `files` and no other file of .github. */
function workspace(files: Record<string, string>): Tree {
  const tree = generatorTree();
  for (const [path, content] of Object.entries(files)) {
    tree.write(path, content);
  }
  return tree;
}

/** A workflow that sets up the workspace at `ref`, with `env` as the lines between its triggers and its jobs. */
const withEnv = (env: string, ref = 'main') => `name: Release

on: push

${env}jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@${ref}
`;

void test.each(
  [
    { form: 'a flow list', before: '[CI]', after: '[Check and test]' },
    {
      form: 'quotes',
      before: "['CI', Lint]",
      after: "['Check and test', Lint]",
    },
    {
      form: 'a block list',
      before: '\n      - Lint # first\n      - CI # then this',
      after: '\n      - Lint # first\n      - Check and test # then this',
    },
  ],
  ({ form, before, after }) =>
    test(`a deploy that starts on the workflow CI, named in ${form}, starts on Check and test`, () => {
      const deploy = (workflows: string) => `# Ships what CI tested.
name: Deploy

on:
  workflow_run:
    workflows: ${workflows}
    types: [completed]

jobs: {}
`;
      const tree = workspace({ [oldPath]: ci, [deployPath]: deploy(before) });

      nameCiWorkflowCheckAndTest(tree);

      assert.equal(tree.read(deployPath, 'utf-8'), deploy(after));
    }),
);

test('a trigger that names another workflow stays', () => {
  const consumers = `name: Consumers

on:
  workflow_run:
    workflows: [Deploy, CI nightly]

jobs: {}
`;
  const path = '.github/workflows/consumers.yml';
  const tree = workspace({ [oldPath]: ci, [path]: consumers });

  nameCiWorkflowCheckAndTest(tree);

  assert.equal(tree.read(path, 'utf-8'), consumers);
});

test('the ci.yml of capricious moves to check-and-test.yml, loses NX_PARALLEL with its paragraph, and keeps every other line', () => {
  const tree = workspace({ [oldPath]: capriciousCi });

  const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

  assert.equal(tree.exists(oldPath), false);
  assert.equal(
    tree.read(newPath, 'utf-8'),
    capriciousCi
      .replace('name: CI\n', 'name: Check and test\n')
      .replace(
        `# Nx runs as many tasks at once as the runner has processors (#6729): every
# nx call here reads NX_PARALLEL, which wins over nx.json.
#
`,
        '',
      )
      .replace('  NX_PARALLEL: 100%\n', ''),
  );
  assert.deepEqual(nextSteps, []);
});

test('each ci.yml that names the workflow follows it in the workflows and zizmor.yml, and another file whose name ends in ci.yml stays', () => {
  const nightly = (name: string) => `name: Nightly

on: push

jobs:
  start:
    runs-on: ubuntu-latest
    steps:
      # As ${name} does.
      - run: gh workflow run ${name}
      - run: gh run list --workflow ${name} --limit 1
      - run: gh run list --workflow=.github/workflows/${name}
      - run: docker compose -f compose.ci.yml -f infra/ci.yml up
      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          workflow-id: ${name}
`;
  const zizmor = (name: string) => `rules:
  template-injection:
    ignore:
      # A choice.
      - ${name}:12
`;
  const path = '.github/workflows/nightly.yaml';
  const tree = workspace({
    [oldPath]: ci,
    [path]: nightly('ci.yml'),
    '.github/zizmor.yml': zizmor('ci.yml'),
  });

  nameCiWorkflowCheckAndTest(tree);

  assert.equal(tree.read(path, 'utf-8'), nightly('check-and-test.yml'));
  assert.equal(
    tree.read('.github/zizmor.yml', 'utf-8'),
    zizmor('check-and-test.yml'),
  );
});

test('a workflow that sets up the workspace loses npm_config_include and its comment, and keeps the rest of its env', () => {
  const tree = workspace({
    [oldPath]: ci,
    [deployPath]: withEnv(`env:
  # Every setup runs under production (ADR 0016 of @zukhruf/nx).
  NODE_ENV: production
  # npm omits devDependencies under NODE_ENV=production; the deploy needs them.
  npm_config_include: dev
  SHA: \${{ github.event.workflow_run.head_sha }}

`),
  });

  nameCiWorkflowCheckAndTest(tree);

  assert.equal(
    tree.read(deployPath, 'utf-8'),
    withEnv(`env:
  # Every setup runs under production (ADR 0016 of @zukhruf/nx).
  NODE_ENV: production
  SHA: \${{ github.event.workflow_run.head_sha }}

`),
  );
});

test('an env that holds only the two variables goes, with the comment that names one of them', () => {
  const tree = workspace({
    [deployPath]: withEnv(`# Every nx call here reads NX_PARALLEL.
env:
  NX_PARALLEL: 100%
  npm_config_include: dev

`),
  });

  nameCiWorkflowCheckAndTest(tree);

  assert.equal(tree.read(deployPath, 'utf-8'), withEnv(''));
});

test('the env of a job that sets up the workspace loses NX_PARALLEL too', () => {
  const release = (env: string) => `name: Release

on: push

jobs:
  release:
    runs-on: ubuntu-latest
${env}    steps:
      - parallel:
          - uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
`;
  const tree = workspace({
    [deployPath]: release(`    env:
      # Every nx call here reads NX_PARALLEL.
      NX_PARALLEL: 100%
`),
  });

  nameCiWorkflowCheckAndTest(tree);

  assert.equal(tree.read(deployPath, 'utf-8'), release(''));
});

test('a comment that also explains a later key stays', () => {
  const tree = workspace({
    [deployPath]: withEnv(`env:
  # NX_PARALLEL and NX_VERBOSE_LOGGING make the log of a run readable.
  NX_PARALLEL: 100%
  NX_VERBOSE_LOGGING: true

`),
  });

  nameCiWorkflowCheckAndTest(tree);

  assert.equal(
    tree.read(deployPath, 'utf-8'),
    withEnv(`env:
  # NX_PARALLEL and NX_VERBOSE_LOGGING make the log of a run readable.
  NX_VERBOSE_LOGGING: true

`),
  );
});

void test.each(
  [
    {
      kind: 'other values',
      workflow: withEnv(
        'env:\n  NX_PARALLEL: 2\n  npm_config_include: optional\n\n',
      ),
    },
    {
      kind: 'a setup-workspace of an older ref',
      workflow: withEnv('env:\n  NX_PARALLEL: 100%\n\n', 'release/0.8.700'),
    },
    {
      kind: 'no setup-workspace',
      workflow: `name: Probe

on: push

env:
  NX_PARALLEL: 100%

jobs:
  probe:
    runs-on: ubuntu-latest
    steps:
      - run: npx nx run-many -t test
`,
    },
  ],
  ({ kind, workflow }) =>
    test(`the env of a workflow with ${kind} stays`, () => {
      const tree = workspace({ [deployPath]: workflow });

      nameCiWorkflowCheckAndTest(tree);

      assert.equal(tree.read(deployPath, 'utf-8'), workflow);
    }),
);

test('a ci.yml with another name keeps its name, as does the trigger on CI, and the env and .gitignore parts still apply', () => {
  const checks = ci.replace('name: CI', 'name: Checks');
  const deploy = (env: string) =>
    withEnv(env).replace(
      'on: push',
      'on:\n  workflow_run:\n    workflows: [CI]',
    );
  const tree = workspace({
    [oldPath]: checks,
    [deployPath]: deploy('env:\n  NX_PARALLEL: 100%\n\n'),
    '.gitignore': 'dist/\ntest-results.xml\n*.tsbuildinfo\n',
  });

  nameCiWorkflowCheckAndTest(tree);

  assert.equal(tree.read(oldPath, 'utf-8'), checks);
  assert.equal(tree.exists(newPath), false);
  assert.equal(tree.read(deployPath, 'utf-8'), deploy(''));
  assert.equal(
    tree.read('.gitignore', 'utf-8'),
    'dist/\ntest-results.xml\ntest-cpu.jsonl\n*.tsbuildinfo\n',
  );
});

void test.each(['dist/\n', 'test-cpu.jsonl\ntest-results.xml\n'], (gitignore) =>
  test(`the .gitignore ${JSON.stringify(gitignore)} stays`, () => {
    const tree = workspace({ '.gitignore': gitignore });

    nameCiWorkflowCheckAndTest(tree);

    assert.equal(tree.read('.gitignore', 'utf-8'), gitignore);
  }),
);

test('a repo with no workflow gets no change', () => {
  const tree = generatorTree();
  const before = changes(tree);

  const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

test('a repo that has check-and-test.yml stays, with a next step only when ci.yml is there too', () => {
  const files = {
    [newPath]: ci,
    [deployPath]: withEnv('env:\n  NX_PARALLEL: 100%\n\n'),
    '.gitignore': 'test-results.xml\n',
  };
  const moved = workspace(files);
  const both = workspace({ ...files, [oldPath]: ci });
  const movedBefore = changes(moved);
  const bothBefore = changes(both);

  const { nextSteps: movedSteps } = nameCiWorkflowCheckAndTest(moved);
  const { nextSteps: bothSteps } = nameCiWorkflowCheckAndTest(both);

  assert.deepEqual(changes(moved), movedBefore);
  assert.deepEqual(changes(both), bothBefore);
  assert.deepEqual(movedSteps, []);
  assert.equal(bothSteps.length, 1);
  assert.match(
    bothSteps[0] ?? '',
    /check-and-test\.yml and .*ci\.yml are both there/,
  );
});

void test.each(['CI', 'Checks'], (name) =>
  test(`a second run on a repo whose ci.yml is named ${name} changes nothing`, () => {
    const tree = workspace({
      [oldPath]: capriciousCi.replace('name: CI\n', `name: ${name}\n`),
      [deployPath]: withEnv('env:\n  npm_config_include: dev\n\n'),
      '.gitignore': 'test-results.xml\n',
    });
    nameCiWorkflowCheckAndTest(tree);
    const first = changes(tree);

    const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

    assert.deepEqual(changes(tree), first);
    assert.deepEqual(nextSteps, []);
  }),
);
