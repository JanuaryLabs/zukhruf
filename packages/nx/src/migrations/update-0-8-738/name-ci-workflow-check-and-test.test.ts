import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';

import { type Tree } from '@nx/devkit';
import { FsTree } from 'nx/src/generators/tree';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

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

/** The next step for the file at `path` with `lines` that still name ci.yml. */
const oldNameStep = (path: string, lines: number[]) =>
  `name-ci-workflow-check-and-test: ${path} still names ci.yml, which is check-and-test.yml now, at line ${lines.join(', ')}. A line can mean the workflow of another repo, or tell what was true before, so each stays; where it means the workflow of this repo, write the new name by hand (#10036).`;

/** The numbers from 1 to `count`. */
const upTo = (count: number) =>
  Array.from({ length: count }, (_, index) => index + 1);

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

void test.each(
  [
    {
      place: 'a badge and a link of the README',
      path: 'README.md',
      before:
        '# Acme\n\n[![CI](https://github.com/acme/acme/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)\n',
      lines: [3],
    },
    {
      place: 'a link to the file beside it',
      path: '.github/workflows/README.md',
      before: '# Workflows\n\nSee [the checks](./ci.yml).\n',
      lines: [3],
    },
    {
      place: 'two lines of an ADR',
      path: 'docs/adr/0010-plan-check.md',
      before:
        '# Plan check\n\nThe step is in `ci.yml`.\n\nSee ci.yml:12, and ci.yml.\n',
      lines: [3, 5],
    },
    {
      place: 'a script',
      path: 'tools/last-run.ts',
      before: "export const workflow = 'ci.yml';\n",
      lines: [1],
    },
    {
      place: 'a workflow that asks the API for the runs of ci.yml',
      path: '.github/workflows/nightly.yml',
      before:
        'name: Nightly\n\non: push\n\njobs:\n  start:\n    steps:\n      - run: gh api repos/acme/acme/actions/workflows/ci.yml/runs\n',
      lines: [8],
    },
  ],
  ({ place, path, before, lines }) =>
    test(`${place} stays, and a next step lists each line that names ci.yml`, () => {
      const tree = workspace({ [oldPath]: ci, [path]: before });

      const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

      assert.equal(tree.read(path, 'utf-8'), before);
      assert.deepEqual(nextSteps, [oldNameStep(path, lines)]);
    }),
);

test('20 files with 20 lines each that name ci.yml give 20 next steps with every line', () => {
  const paths = upTo(20).map((index) => `runs/${index + 100}.json`);
  const tree = workspace({
    [oldPath]: ci,
    ...Object.fromEntries(paths.map((path) => [path, 'ci.yml\n'.repeat(20)])),
  });

  const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

  assert.deepEqual(
    nextSteps,
    paths.map((path) => oldNameStep(path, upTo(20))),
  );
});

void test.each(
  [
    {
      kind: 'a file with 5000 lines',
      files: { 'data/runs.jsonl': '{"file":"ci.yml"}\n'.repeat(5000) },
      listed: [{ path: 'data/runs.jsonl', lines: upTo(20) }],
      rest: '20 of the 5000 lines, and 1 of the 1 files',
    },
    {
      kind: '3000 files with a line',
      files: Object.fromEntries(
        upTo(3000).map((index) => [`runs/${index + 1000}.json`, 'ci.yml\n']),
      ),
      listed: upTo(20).map((index) => ({
        path: `runs/${index + 1000}.json`,
        lines: [1],
      })),
      rest: '20 of the 3000 lines, and 20 of the 3000 files',
    },
  ],
  ({ kind, files, listed, rest }) =>
    test(`${kind} that names ci.yml: the next steps stop at 20, and the last one counts the rest`, () => {
      const tree = workspace({ [oldPath]: ci, ...files });

      const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

      assert.deepEqual(
        nextSteps.slice(0, -1),
        listed.map(({ path, lines }) => oldNameStep(path, lines)),
      );
      assert.ok(
        nextSteps
          .at(-1)
          ?.startsWith(
            `name-ci-workflow-check-and-test: the steps above list ${rest}, that still name ci.yml (#10036). `,
          ),
        nextSteps.at(-1),
      );
    }),
);

test('the command of the last next step lists the lines that the migration finds, and no other', async () => {
  const names = [
    'ci.yml',
    '(./ci.yml)',
    '.github/workflows/ci.yml',
    'actions/workflows/ci.yml/badge.svg',
    'It is ci.yml.',
    'ci.yml:12',
    "workflow: 'ci.yml'",
  ];
  const others = [
    'compose.ci.yml',
    'infra/ci.yml',
    'infra/./ci.yml',
    '../ci.yml',
    'ci.yml.bak',
    'ci.yml-old',
    'workflows%2Fci.yml',
  ];
  const text = `${[...others, ...names].join('\n')}\n`;
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files: {
      [oldPath]: ci,
      'a.txt': text,
      'b.txt': 'ci.yml\n'.repeat(21),
      '.gitignore': 'ignored.txt\n',
      'ignored.txt': text,
      'logo.png': '\0 ci.yml \0\n',
    },
  });
  await symlink('a.txt', join(folder.path, 'link.txt'));
  const run = async (script: string) =>
    new Command('sh', ['-c', script], {
      cwd: folder.path,
      env: process.env,
      clock: globalThis,
    }).run();
  await run('git init --quiet');

  const { nextSteps } = nameCiWorkflowCheckAndTest(
    new FsTree(folder.path, false),
  );

  const [command = ''] = /git grep .*$/.exec(nextSteps.at(-1) ?? '') ?? [];
  assert.deepEqual(nextSteps.slice(0, -1), [
    oldNameStep(
      'a.txt',
      names.map((_, index) => others.length + index + 1),
    ),
    oldNameStep('b.txt', upTo(20)),
  ]);
  const { stdout } = await run(command);
  assert.deepEqual(stdout.trimEnd().split('\n'), [
    ...names.map((name, index) => `a.txt:${others.length + index + 1}:${name}`),
    ...upTo(21).map((line) => `b.txt:${line}:ci.yml`),
  ]);
});

test('a line that symbolic links reach too is listed once, at its own path', async () => {
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files: { [oldPath]: ci, 'docs/adr/0001.md': 'ci.yml\n' },
  });
  await symlink('adr/0001.md', join(folder.path, 'docs/first.md'));
  await symlink('..', join(folder.path, 'docs/root'));

  const { nextSteps } = nameCiWorkflowCheckAndTest(
    new FsTree(folder.path, false),
  );

  assert.deepEqual(nextSteps, [oldNameStep('docs/adr/0001.md', [1])]);
});

void test.each(
  [
    {
      kind: 'names another file that ends in ci.yml',
      files: {
        [oldPath]: ci,
        'README.md':
          'compose.ci.yml, infra/ci.yml, infra/./ci.yml, ../ci.yml, ci.yml.bak and ci.yml-old\n',
      },
    },
    {
      kind: 'names ci.yml in a file that Git ignores',
      files: {
        [oldPath]: ci,
        '.gitignore': 'dist/\n',
        'dist/notes.md': 'ci.yml\n',
      },
    },
    {
      kind: 'has the bytes of ci.yml in a binary file',
      files: { [oldPath]: ci, 'logo.png': '\u0089PNG\n\0 ci.yml \0' },
    },
    {
      kind: 'names a ci.yml that keeps its name',
      files: {
        [oldPath]: ci.replace('name: CI', 'name: Checks'),
        'README.md': 'ci.yml\n',
      },
    },
  ],
  ({ kind, files }) =>
    test(`a repo that ${kind} gets no next step`, () => {
      const tree = workspace(files);

      const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

      assert.deepEqual(nextSteps, []);
    }),
);

test('a second run after a rename gives no next step for a document that still names ci.yml', () => {
  const tree = workspace({ [oldPath]: ci, 'README.md': 'ci.yml\n' });
  nameCiWorkflowCheckAndTest(tree);

  const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

  assert.deepEqual(nextSteps, []);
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
      form: 'in braces',
      workflow: withEnv(
        'env: { NX_PARALLEL: 100%, npm_config_include: dev }\n\n',
      ),
      steps: [
        { line: 5, variable: 'npm_config_include' },
        { line: 5, variable: 'NX_PARALLEL' },
      ],
    },
    {
      form: 'in braces, with other values',
      workflow: withEnv(
        'env: { NX_PARALLEL: 2, npm_config_include: optional }\n\n',
      ),
      steps: [],
    },
    {
      form: 'that is an alias',
      workflow: `x-env: &nx
  NX_PARALLEL: 100%

${withEnv('env: *nx\n\n')}`,
      steps: [{ line: 8, variable: 'NX_PARALLEL' }],
    },
  ],
  ({ form, workflow, steps }) =>
    test(`an env ${form} stays, with a next step for each variable that setup-workspace sets itself`, () => {
      const tree = workspace({ [deployPath]: workflow });

      const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

      assert.equal(tree.read(deployPath, 'utf-8'), workflow);
      assert.deepEqual(
        nextSteps,
        steps.map(
          ({ line, variable }) =>
            `name-ci-workflow-check-and-test: ${deployPath}:${line} sets ${variable} in an env that is in braces or an alias, so it stays; setup-workspace@main sets it itself, so remove it by hand (#10726).`,
        ),
      );
    }),
);

/** The next step for the env on `line` whose NX_PARALLEL the rest of the file needs. */
const neededStep = (line: number) =>
  `name-ci-workflow-check-and-test: ${deployPath}:${line} sets NX_PARALLEL in an env that stays: without the line of NX_PARALLEL, the file is not valid YAML or another value in it changes, as when an alias reads it. setup-workspace@main sets it itself, so remove it by hand, after each alias that reads it has a value of its own (#10738).`;

/** An anchor with one alias more than yaml reads by default. */
const readOften = `x-branch: &branch main
x-branches:
${'  - *branch\n'.repeat(101)}
`;

/** withEnv with `jobEnv` as the env of its job. */
const withJobEnv = (env: string, jobEnv: string) =>
  withEnv(env).replace(
    '    runs-on: ubuntu-latest\n',
    `    runs-on: ubuntu-latest\n    env${jobEnv}\n`,
  );

test('an env that a job reads through an alias keeps its only variable, with a next step for the env and one for the alias', () => {
  const workflow = withJobEnv('env: &nx\n  NX_PARALLEL: 100%\n\n', ': *nx');
  const tree = workspace({ [deployPath]: workflow });

  const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

  assert.equal(tree.read(deployPath, 'utf-8'), workflow);
  assert.deepEqual(nextSteps, [
    neededStep(5),
    `name-ci-workflow-check-and-test: ${deployPath}:11 sets NX_PARALLEL in an env that is in braces or an alias, so it stays; setup-workspace@main sets it itself, so remove it by hand (#10726).`,
  ]);
});

void test.each(
  [
    {
      reason: 'whose anchor a merge key reads',
      workflow: withJobEnv(
        'env: &nx\n  NX_PARALLEL: 100%\n\n',
        ':\n      <<: *nx\n      SHA: main',
      ),
      line: 5,
    },
    {
      reason: 'that a job without setup-workspace reads too',
      workflow: `${withEnv('env: &nx\n  NX_PARALLEL: 100%\n  SHA: main\n\n')}  probe:
    runs-on: ubuntu-latest
    env: *nx
    steps:
      - run: npx nx run-many -t test
`,
      line: 5,
    },
    {
      reason: 'where an alias reads the value of the variable',
      workflow: withJobEnv(
        'env:\n  NX_PARALLEL: &all 100%\n\n',
        ':\n      WORKERS: *all',
      ),
      line: 5,
    },
    {
      reason: 'where an alias would read an older anchor of the same name',
      workflow: `x-workers: &all 1

${withJobEnv('env:\n  NX_PARALLEL: &all 100%\n\n', ':\n      WORKERS: *all')}`,
      line: 7,
    },
    {
      reason: 'that holds an alias of itself',
      workflow: withEnv('env: &nx\n  NX_PARALLEL: 100%\n  SELF: *nx\n\n'),
      line: 5,
    },
    {
      reason: 'where the value stands on the line below its key',
      workflow: withEnv('env:\n  NX_PARALLEL:\n    100%\n  SHA: main\n\n'),
      line: 5,
    },
    {
      reason: 'in a file that is not valid YAML',
      workflow: `${withEnv('env:\n  NX_PARALLEL: 100%\n\n')}x-open: [\n`,
      line: 5,
    },
    {
      reason: 'in a file where each of 12 anchors reads the one above it twice',
      workflow: `${withEnv('env:\n  NX_PARALLEL: 100%\n\n')}
x-0: &x0 [a]
${Array.from({ length: 12 }, (_, index) => `x-${index + 1}: &x${index + 1} [*x${index}, *x${index}]\n`).join('')}`,
      line: 5,
    },
  ],
  ({ reason, workflow, line }) =>
    test(`an env ${reason} keeps NX_PARALLEL, with a next step`, () => {
      const tree = workspace({ [deployPath]: workflow });

      const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

      assert.equal(tree.read(deployPath, 'utf-8'), workflow);
      assert.deepEqual(nextSteps, [neededStep(line)]);
    }),
);

void test.each(
  [
    {
      reason: 'an anchor that no alias reads',
      before: withEnv('env: &nx\n  NX_PARALLEL: 100%\n\n'),
      after: withEnv(''),
    },
    {
      reason: 'another variable for the job that reads its anchor',
      before: withJobEnv(
        'env: &nx\n  NX_PARALLEL: 100%\n  SHA: main\n\n',
        ': *nx',
      ),
      after: withJobEnv('env: &nx\n  SHA: main\n\n', ': *nx'),
    },
    {
      reason: 'an anchor elsewhere in the file that 101 aliases read',
      before: `${readOften}${withEnv('env:\n  NX_PARALLEL: 100%\n\n')}`,
      after: `${readOften}${withEnv('')}`,
    },
  ],
  ({ reason, before, after }) =>
    test(`an env with ${reason} loses NX_PARALLEL`, () => {
      const tree = workspace({ [deployPath]: before });

      const { nextSteps } = nameCiWorkflowCheckAndTest(tree);

      assert.equal(tree.read(deployPath, 'utf-8'), after);
      assert.deepEqual(nextSteps, []);
    }),
);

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
