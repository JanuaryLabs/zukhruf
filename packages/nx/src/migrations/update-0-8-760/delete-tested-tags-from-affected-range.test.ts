import assert from 'node:assert/strict';

import { check } from 'prettier';

import { test } from '@zukhruf/parameterized-test';

import npmReleaseGenerator from '../../generators/npm-release/generator.ts';
import {
  changes,
  generatedFile,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import deleteTestedTagsFromAffectedRange from './delete-tested-tags-from-affected-range.ts';

const checkPath = '.github/workflows/check-and-test.yml';
const deployPath = '.github/workflows/deploy.yml';

/** A workflow whose one job has `steps`. */
const workflow = (steps: string) => `name: Check and test
on: push
jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
${steps}`;

/** A workflow with one affected-range step, which has the lines `inputs`, and a step after it. */
const stepWith = (inputs: string) =>
  workflow(`      - name: Find what changed
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
${inputs}
      # The checks of the whole tree run beside the affected targets.
      - run: npx nx sync:check
`);

/** The two lines that npm-release wrote in each affected-range step until #8378. */
const generatedInput = "        with:\n          tested-tags: ''\n";

void test.each(
  [
    {
      repo: 'elt',
      path: checkPath,
      before: workflow(`      - name: Find what changed
        if: env.SELECTION == 'affected'
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''

      # The checks of the whole tree run beside the affected targets.
      - name: Check Nx workspace sync
        background: true
        run: npx nx sync:check

  sqlserver:
    steps:
      - name: Find what changed
        if: env.SELECTION == 'affected'
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''

      - name: Lint, type check, test and build what changed
        run: npx nx "$SELECTION" -t lint typecheck test build --exclude='*,!elt-sqlserver,!sdk-microsoft-sql-server,!source-microsoft-sql-server,!vectorizer'

  macos:
    steps:
      - name: Find what changed
        if: env.SELECTION == 'affected'
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''

      - name: Lint, type check, test and build what changed
        run: npx nx "$SELECTION" -t lint typecheck test build --exclude='*,!tag:platform:darwin,!source-local-directory'
`),
    },
    {
      repo: 'deepagents',
      path: checkPath,
      before:
        workflow(`      # The release tags each push, also one that CI has not checked yet, so a
      # release tag is no base: the base is the last green run only.
      - name: Find what changed
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''

      # The checks of the whole tree run beside the affected targets.
      - name: Check Nx workspace sync
        background: true
        run: npx nx sync:check

  plan:
    steps:
      # The release tags each push, also one that CI has not checked yet, so a
      # release tag is no base: the base is the last green run only.
      - name: Find what changed
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''

      - name: Plan the test machines
        id: plan
        uses: JanuaryLabs/zukhruf/.github/actions/test-plan@main
        with:
          selection: affected
          target-minutes: '12'
          max-machines: '8'
`),
    },
    {
      repo: 'semantic-layer',
      path: checkPath,
      before:
        workflow(`      # A release tag here can be on a commit that this workflow has not passed.
      - name: Find what changed
        if: env.SELECTION == 'affected'
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''

      - parallel:
          - name: Check Nx workspace sync
            run: npx nx sync:check

  plan:
    steps:
      - name: Find what changed
        if: env.SELECTION == 'affected'
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''

      - name: Plan the test machines
        id: plan
        uses: JanuaryLabs/zukhruf/.github/actions/test-plan@main
        with:
          selection: \${{ env.SELECTION }}
          target-minutes: '15'
          max-machines: '5'
`),
    },
    {
      repo: 'sdk-it',
      path: '.github/workflows/ci.yml',
      before: workflow(`      - name: Set up the workspace
        uses: JanuaryLabs/zukhruf/.github/actions/setup-workspace@main
        with:
          nx-cache-server: \${{ vars.NX_SELF_HOSTED_REMOTE_CACHE_SERVER }}
          nx-cache-token: \${{ secrets.NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN }}

      # The release tags each push, also one that CI has not checked yet, so a
      # release tag is no base: the base is the last green run only.
      - name: Find what changed
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: ''

      # The checks of the whole tree run beside the affected targets. None of
      # them runs an Nx build task.
      - name: Check Nx workspace sync
        background: true
        run: npx nx sync:check
`),
    },
  ],
  ({ repo, path, before }) =>
    test(`each affected-range step of ${repo} loses its with, and every other line stays`, () => {
      const tree = generatorTree();
      tree.write(path, before);

      const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

      assert.equal(
        generatedFile(tree, path),
        before.replaceAll(generatedInput, ''),
      );
      assert.deepEqual(nextSteps, []);
    }),
);

test('a repo that npm-release set up before #8378 gets the workflow that npm-release writes now', async () => {
  const tree = await initializedTree();
  await npmReleaseGenerator(tree);
  const today = generatedFile(tree, checkPath);
  const withInput = today.replaceAll(
    'actions/affected-range@main\n',
    `actions/affected-range@main\n${generatedInput}`,
  );
  const before = withInput.replace(
    'so no tag moves that base.',
    "so no tag moves that base (tested-tags: '').",
  );
  assert.notEqual(withInput, today);
  assert.notEqual(before, withInput);
  tree.write(checkPath, before);

  const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

  assert.equal(generatedFile(tree, checkPath), today);
  assert.deepEqual(nextSteps, []);
});

void test.each(
  [
    { repo: 'capricious', path: checkPath },
    { repo: 'tokenshare', path: '.github/workflows/ci.yml' },
  ],
  ({ repo, path }) =>
    test(`the comment that npm-release wrote in ${repo} no longer names the input`, () => {
      const ci = (
        base: string,
        input: string,
      ) => `# before it, and affected-range starts at the last green run, so the next run
# checks every commit it skipped. A release tag can be on a commit that CI has
# not checked yet, so no tag moves that base${base}. On a pull
# request a new push cancels the run in progress. A full run is a group of its
# own, so it never waits behind a push run or replaces one.
concurrency:
  group: \${{ github.workflow }}

jobs:
  ci:
    steps:
      - name: Find what changed
        if: env.SELECTION == 'affected'
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
${input}
      - run: npx nx affected -t test
`;
      const tree = generatorTree();
      tree.write(path, ci(" (tested-tags: '')", generatedInput));

      deleteTestedTagsFromAffectedRange(tree);

      assert.equal(generatedFile(tree, path), ci('', ''));
    }),
);

test('the deploy of tokenshare keeps its other inputs, and loses the input with the comment that explains it', () => {
  const deploy = (input: string) =>
    workflow(`      # The base is the last successful deploy, so a change whose rollout
      # failed stays affected until a rollout succeeds. Before the first
      # deploy, everything counts as changed.
      - name: Find what changed since the last deploy
        if: steps.tested.outputs.current == 'true'
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          workflow-id: deploy.yml
          last-successful-event: workflow_run
${input}
      # The images hold the projects that their Dockerfiles build.
      - name: Find whether an image changed
        uses: JanuaryLabs/zukhruf/.github/actions/affected-projects@main
        with:
          # The broker project depends on cli, so a change to either rebuilds.
          projects: '@tokenshare/broker'
`);
  const tree = generatorTree();
  tree.write(
    deployPath,
    deploy(`          # A release tag marks what npm got, not what the broker runs: the
          # release tags each push before its deploy, so with release/* as a
          # base a deploy skipped 233da15's broker change. The base is the
          # last successful deploy only, as ci.yml does for CI.
          tested-tags: ''
`),
  );

  const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

  assert.equal(generatedFile(tree, deployPath), deploy(''));
  assert.deepEqual(nextSteps, []);
});

void test.each(
  [
    {
      form: 'double quotes',
      inputs: '        with:\n          tested-tags: ""\n',
    },
    { form: 'no value', inputs: '        with:\n          tested-tags:\n' },
    { form: 'null', inputs: '        with:\n          tested-tags: null\n' },
    {
      form: 'comments',
      inputs:
        "        # tested-tags is empty: no tag is a base.\n        with: # none\n          # No tag.\n          tested-tags: '' # none\n",
    },
    { form: 'braces', inputs: "        with: { tested-tags: '' }\n" },
    {
      form: 'braces and no colon',
      inputs: '        with: { tested-tags }\n',
    },
    {
      form: 'braces on lines of their own',
      inputs: "        with: {\n          tested-tags: '',\n        } # none\n",
    },
  ],
  ({ form, inputs }) =>
    test(`an empty input written with ${form} goes from a .yaml file, with its with`, () => {
      const path = '.github/workflows/nightly.yaml';
      const tree = generatorTree();
      tree.write(path, stepWith(inputs));

      const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

      assert.equal(generatedFile(tree, path), stepWith(''));
      assert.deepEqual(nextSteps, []);
    }),
);

void test.each(
  [
    {
      form: 'first in braces',
      before: stepWith(
        "        with: { tested-tags: '', workflow-id: deploy.yml }",
      ),
      after: stepWith('        with: { workflow-id: deploy.yml }'),
    },
    {
      form: 'last in braces',
      before: stepWith(
        "        with: { workflow-id: deploy.yml, tested-tags: '' } # ours",
      ),
      after: stepWith('        with: { workflow-id: deploy.yml } # ours'),
    },
    {
      form: 'last in braces with no colon',
      before: stepWith(
        '        with: { workflow-id: deploy.yml, tested-tags }',
      ),
      after: stepWith('        with: { workflow-id: deploy.yml }'),
    },
    {
      form: 'below a comment and a blank line',
      before: stepWith(`        with:
          workflow-id: deploy.yml
          # The last deploy.

          tested-tags: ''`),
      after: stepWith(`        with:
          workflow-id: deploy.yml
          # The last deploy.
`),
    },
    {
      form: 'above a key with a comment of its own',
      before: stepWith(`        with:
          tested-tags: ''
          # The last deploy.
          workflow-id:   'deploy.yml'`),
      after: stepWith(`        with:
          # The last deploy.
          workflow-id:   'deploy.yml'`),
    },
    {
      form: 'below a comment that names another input',
      before: stepWith(`        with:
          # With workflow-id, no tag is a base.
          tested-tags: ''
          workflow-id: deploy.yml`),
      after: stepWith(`        with:
          # With workflow-id, no tag is a base.
          workflow-id: deploy.yml`),
    },
    {
      form: 'that is an empty block scalar above another input',
      before: stepWith(`        with:
          tested-tags: |
          workflow-id: deploy.yml`),
      after: stepWith(`        with:
          workflow-id: deploy.yml`),
    },
    {
      form: 'that is an empty block scalar right above the next step',
      before:
        workflow(`      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: >-
      - run: npm test
`),
      after:
        workflow(`      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
      - run: npm test
`),
    },
    {
      form: 'that is an empty block scalar above a blank line and another key',
      before: stepWith(`        with:
          tested-tags: |

        env:
          NX_VERBOSE: 1`),
      after: stepWith(`
        env:
          NX_VERBOSE: 1`),
    },
    {
      form: 'whose with stands below a comment on the action',
      before: stepWith(`        # The action needs the permission actions: read.
        with:
          tested-tags: ''`),
      after: stepWith(
        '        # The action needs the permission actions: read.',
      ),
    },
    {
      form: 'whose with stands below a key that is commented out',
      before: stepWith(`        # env:
        #   NX_VERBOSE: 1
        with:
          tested-tags: ''`),
      after: stepWith(`        # env:
        #   NX_VERBOSE: 1`),
    },
    {
      form: 'with only the paragraph above its with that names it',
      before: stepWith(`        # The action needs the permission actions: read.
        #
        # No tag is a base, so tested-tags is empty.
        #
        # The checkout has the whole history.
        with:
          tested-tags: ''`),
      after: stepWith(`        # The action needs the permission actions: read.
        #
        # The checkout has the whole history.`),
    },
    {
      form: 'with the first paragraph above its with, which names it',
      before: stepWith(`        # No tag is a base, so tested-tags is empty.
        #
        # The checkout has the whole history.
        with:
          workflow-id: deploy.yml
          tested-tags: ''`),
      after: stepWith(`        # The checkout has the whole history.
        with:
          workflow-id: deploy.yml`),
    },
    {
      form: 'whose with stands below a comment that also names another input',
      before:
        stepWith(`        # No tested-tags and no workflow-id: the defaults.
        with:
          tested-tags: ''`),
      after: stepWith(
        '        # No tested-tags and no workflow-id: the defaults.',
      ),
    },
    {
      form: 'below another input that is commented out',
      before: stepWith(`        with:
          workflow-id: deploy.yml
          # last-successful-event: workflow_run
          tested-tags: ''`),
      after: stepWith(`        with:
          workflow-id: deploy.yml
          # last-successful-event: workflow_run`),
    },
    {
      form: 'with only the last paragraph of the comment above it',
      before: stepWith(`        with:
          workflow-id: deploy.yml
          # The deploy file was renamed, see #12.
          #
          # No tag is a base.
          tested-tags: ''`),
      after: stepWith(`        with:
          workflow-id: deploy.yml
          # The deploy file was renamed, see #12.`),
    },
    {
      form: 'below a block scalar whose last line starts with #',
      before: stepWith(`        with:
          workflow-id: |
            deploy.yml
            # tested-tags
          tested-tags: ''`),
      after: stepWith(`        with:
          workflow-id: |
            deploy.yml
            # tested-tags`),
    },
    {
      form: 'whose with stands below a block scalar whose last line names it after #',
      before: stepWith(`        env:
          NOTE: |
            Ours.
            # tested-tags
        with:
          tested-tags: ''`),
      after: stepWith(`        env:
          NOTE: |
            Ours.
            # tested-tags`),
    },
    {
      form: 'on a line of its own at the end of braces',
      before: stepWith(`        with: {
          workflow-id: deploy.yml, # The last deploy.
          tested-tags: '', # none
        }`),
      after: stepWith(`        with: {
          workflow-id: deploy.yml, # The last deploy.
        }`),
    },
    {
      form: 'right behind the opening brace, above an input with a comment',
      before: stepWith(`        with: { tested-tags: '',
          # The last deploy.
          workflow-id: deploy.yml }`),
      after: stepWith(`        with: {${' '}
          # The last deploy.
          workflow-id: deploy.yml }`),
    },
    {
      form: 'above an input whose comma starts its line',
      before: stepWith(`        with: {
          tested-tags: '' # none
          , workflow-id: deploy.yml # The last deploy.
        }`),
      after: stepWith(`        with: {
          workflow-id: deploy.yml # The last deploy.
        }`),
    },
    {
      form: 'above a comment on the input whose comma starts its line',
      before: stepWith(`        with: {
          tested-tags: ''
          # The last deploy.
          , workflow-id: deploy.yml
        }`),
      after: stepWith(`        with: {
          # The last deploy.
          workflow-id: deploy.yml
        }`),
    },
    {
      form: 'above a comment that names the input whose comma starts its line',
      before: stepWith(`        with: {
          tested-tags: '' # none
          # workflow-id: the deploy, never CI
          , workflow-id: deploy.yml
        }`),
      after: stepWith(`        with: {
          # workflow-id: the deploy, never CI
          workflow-id: deploy.yml
        }`),
    },
    {
      form: 'above a comma on a line of its own',
      before: stepWith(`        with: {
          tested-tags: ''
          ,
          workflow-id: deploy.yml
        }`),
      after: stepWith(`        with: {
          workflow-id: deploy.yml
        }`),
    },
    {
      form: 'between two inputs, each behind a comma that starts its line',
      before: stepWith(`        with: { workflow-id: deploy.yml
          , tested-tags: '' # none
          # Only a deploy that a green run started.
          , last-successful-event: workflow_run
        }`),
      after: stepWith(`        with: { workflow-id: deploy.yml
          # Only a deploy that a green run started.
          , last-successful-event: workflow_run
        }`),
    },
    {
      form: 'behind the opening brace, above a comment and a comma that starts its line',
      before: stepWith(`        with: { tested-tags: ''
          # The last deploy.
          , workflow-id: deploy.yml }`),
      after: stepWith(`        with: {${' '}
          # The last deploy.
          workflow-id: deploy.yml }`),
    },
    {
      form: 'between a blank line inside its with and a blank line below',
      before: stepWith(`        with:

          tested-tags: ''
`),
      after: stepWith(''),
    },
    {
      form: 'in a step that starts with its with and a comment',
      before: workflow(`      # tested-tags is empty in this step.
      - with:
          workflow-id: deploy.yml
          # No tag is a base.
          tested-tags: ''
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
`),
      after: workflow(`      # tested-tags is empty in this step.
      - with:
          workflow-id: deploy.yml
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
`),
    },
    {
      form: 'in a step that is in braces',
      before: workflow(
        "      - { uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main, with: { tested-tags: '' } }\n",
      ),
      after: workflow(
        '      - { uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main }\n',
      ),
    },
    {
      form: 'in a step that starts with its with',
      before: workflow(`      - with:
          tested-tags: ''
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
`),
      after: workflow(
        '      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main\n',
      ),
    },
    {
      form: 'at the end of a file with no last newline',
      before:
        workflow(`      - uses: "JanuaryLabs/zukhruf/.github/actions/affected-range@main" # ours
        with:
          tested-tags: ''`),
      after:
        workflow(`      - uses: "JanuaryLabs/zukhruf/.github/actions/affected-range@main" # ours
`),
    },
  ],
  ({ form, before, after }) =>
    test(`an empty input ${form} goes, and the rest of the step stays`, () => {
      const tree = generatorTree();
      tree.write(deployPath, before);

      const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

      assert.equal(generatedFile(tree, deployPath), after);
      assert.deepEqual(nextSteps, []);
    }),
);

void test.each(
  [
    {
      place: 'between two blank lines',
      before: stepWith(`
        with:
          tested-tags: ''
`),
      after: stepWith(''),
    },
    {
      place: 'in braces between two blank lines',
      before: stepWith(`
        with: { tested-tags: '' }
`),
      after: stepWith(''),
    },
    {
      place: 'below a blank line and a comment that names the input',
      before: stepWith(`
        # No tag is a base, so tested-tags is empty.
        with:
          tested-tags: ''
`),
      after: stepWith(''),
    },
    {
      place: 'below a blank line at the end of the file',
      before:
        workflow(`      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main

        with:
          tested-tags: ''
`),
      after: workflow(
        '      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main\n',
      ),
    },
  ],
  ({ place, before, after }) =>
    test(`a workflow whose with goes ${place} still passes the check of prettier`, async () => {
      const options = { parser: 'yaml', singleQuote: true };
      assert.ok(await check(before, options));
      const tree = generatorTree();
      tree.write(deployPath, before);

      deleteTestedTagsFromAffectedRange(tree);

      assert.equal(generatedFile(tree, deployPath), after);
      assert.ok(await check(generatedFile(tree, deployPath), options));
    }),
);

/** The two shapes that the known repos have, with the text after the migration. */
const plainShapes = [
  {
    shape: 'alone in its with',
    before: stepWith(generatedInput),
    after: stepWith(''),
  },
  {
    shape: 'beside another input',
    before: stepWith(`        with:
          workflow-id: deploy.yml
          # The base is the last deploy.
          #
          # No tag is a base.
          tested-tags: ''
`),
    after: stepWith(`        with:
          workflow-id: deploy.yml
          # The base is the last deploy.
`),
  },
];

void test.each(plainShapes, ({ shape, before }) =>
  test(`after an empty input ${shape} is gone, a second run changes nothing`, () => {
    const tree = generatorTree();
    tree.write(deployPath, before);
    deleteTestedTagsFromAffectedRange(tree);
    const first = changes(tree);

    const second = deleteTestedTagsFromAffectedRange(tree);

    assert.deepEqual(changes(tree), first);
    assert.deepEqual(second.nextSteps, []);
  }),
);

void test.each(plainShapes, ({ shape, before, after }) =>
  test(`an empty input ${shape} goes from a file with Windows line ends, which keeps them`, () => {
    const tree = generatorTree();
    tree.write(deployPath, before.replaceAll('\n', '\r\n'));

    const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

    assert.equal(
      generatedFile(tree, deployPath),
      after.replaceAll('\n', '\r\n'),
    );
    assert.deepEqual(nextSteps, []);
  }),
);

void test.each(
  [
    {
      form: 'a value',
      kept: `        with:
          workflow-id: deploy.yml
          tested-tags: 'deployed/*'
`,
      line: 12,
      says: /Decide whether that base is right for the step, then delete/,
    },
    {
      form: 'an expression',
      kept: `        with:
          tested-tags: \${{ vars.BASE_TAGS }}
`,
      line: 11,
      says: /Decide whether that base is right for the step, then delete/,
    },
    {
      form: 'a block scalar with text',
      kept: `        with:
          tested-tags: |
            deployed/*
`,
      line: 11,
      says: /Decide whether that base is right for the step, then delete/,
    },
    {
      form: 'an anchor on its value',
      kept: `        with:
          tested-tags: &none ''
      - run: echo "$TAGS"
        env:
          TAGS: *none
`,
      line: 11,
      says: /Move the anchor first, then delete the line/,
    },
    {
      form: 'an anchor that another step reads',
      kept: `        with: &inputs
          tested-tags: ''
      - uses: acme/actions/tags@main
        with: *inputs
`,
      line: 11,
      says: /Move the anchor first, then delete the line/,
    },
  ],
  ({ form, kept, line, says }) =>
    test(`an input with ${form} stays, with a next step that names its line after the edit above it, also on a second run`, () => {
      const steps = (input: string) =>
        workflow(`      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
${input}      # Ours.
      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
${kept}`);
      const tree = generatorTree();
      tree.write(deployPath, steps(generatedInput));

      const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);
      const first = changes(tree);
      const second = deleteTestedTagsFromAffectedRange(tree);

      assert.equal(generatedFile(tree, deployPath), steps(''));
      assert.equal(nextSteps.length, 1);
      assert.ok(
        nextSteps[0]?.includes(
          `${deployPath}:${line} gives affected-range the input tested-tags`,
        ),
        nextSteps[0],
      );
      assert.match(nextSteps[0] ?? '', says);
      assert.deepEqual(changes(tree), first);
      assert.deepEqual(second.nextSteps, nextSteps);
    }),
);

void test.each(
  [
    {
      form: 'its with through an alias of a map above the jobs',
      text: `x-inputs: &inputs
  tested-tags: ''
${stepWith('        with: *inputs')}`,
      line: 11,
      alias: '*inputs',
      inputLine: 2,
    },
    {
      form: 'its with through an alias of the inputs of another action',
      text: workflow(`      - uses: acme/actions/tags@main
        with: &inputs
          tested-tags: ''
      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with: *inputs
`),
      line: 11,
      alias: '*inputs',
      inputLine: 9,
    },
    {
      form: 'its uses through an alias',
      text: workflow(`      - uses: &action JanuaryLabs/zukhruf/.github/actions/affected-range@main
      - uses: *action
        with:
          tested-tags: ''
`),
      line: 8,
      alias: '*action',
      inputLine: 10,
    },
    {
      form: 'the empty value through an alias',
      text: workflow(`      - env:
          TAGS: &none ''
        uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
        with:
          tested-tags: *none
`),
      line: 11,
      alias: '*none',
      inputLine: 11,
    },
  ],
  ({ form, text, line, alias, inputLine }) =>
    test(`a step that reads ${form} stays, with a next step that names the line of the alias and of the input`, () => {
      const tree = generatorTree();
      tree.write(deployPath, text);

      const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

      assert.equal(generatedFile(tree, deployPath), text);
      assert.equal(nextSteps.length, 1);
      assert.ok(
        nextSteps[0]?.includes(
          `${deployPath}:${line} is in an affected-range step that reads the alias ${alias},`,
        ),
        nextSteps[0],
      );
      assert.ok(
        nextSteps[0]?.includes(`Its input tested-tags, on line ${inputLine},`),
        nextSteps[0],
      );
    }),
);

void test.each(
  [
    { kind: 'a sha', ref: '4d7e1a90c2b35f68de01a7b94c3f52e8d6a0b1c7' },
    { kind: 'a tag', ref: 'release/0.8.750' },
    { kind: 'another branch', ref: 'main-next' },
  ],
  ({ kind, ref }) =>
    test(`a step pinned to ${kind} keeps the input, with a next step that names its ref, beside a step at main that loses it`, () => {
      const steps = (
        input: string,
      ) => `# The pinned step: so no tag moves that base (tested-tags: '').
${workflow(`      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@main
${input}      # Pinned.
      - uses: JanuaryLabs/zukhruf/.github/actions/affected-range@${ref}
${generatedInput}`)}`;
      const tree = generatorTree();
      tree.write(deployPath, steps(generatedInput));

      const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

      assert.equal(generatedFile(tree, deployPath), steps(''));
      assert.equal(nextSteps.length, 1);
      assert.ok(
        nextSteps[0]?.includes(
          `${deployPath}:12 gives affected-range@${ref} the input tested-tags`,
        ),
        nextSteps[0],
      );
      assert.match(
        nextSteps[0] ?? '',
        /Delete tested-tags when the step moves to @main/,
      );
    }),
);

test('a workflow whose only affected-range step is pinned gets no edit', () => {
  const pinned = stepWith(generatedInput).replace(
    'affected-range@main',
    'affected-range@release/0.8.750',
  );
  const tree = generatorTree();
  tree.write(deployPath, pinned);
  const before = changes(tree);

  const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

  assert.deepEqual(changes(tree), before);
  assert.equal(nextSteps.length, 1);
});

test('a workflow that is not valid YAML stays, with a next step that names it', () => {
  const broken = stepWith(`${generatedInput}      workflow-id: deploy.yml`);
  const tree = generatorTree();
  tree.write(deployPath, broken);

  const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

  assert.equal(generatedFile(tree, deployPath), broken);
  assert.equal(nextSteps.length, 1);
  assert.match(nextSteps[0] ?? '', /workflows\/deploy\.yml is not valid YAML/);
});

void test.each(
  [
    {
      form: 'the input of another action',
      text: workflow(
        `      - uses: acme/actions/affected-range@main\n${generatedInput}`,
      ),
    },
    {
      form: 'another comment on the input',
      text: `# No tag is a base (tested-tags: '').\n${stepWith('')}`,
    },
    {
      form: 'an affected-range step with other inputs only',
      text: `# Once with tested-tags.\n${stepWith('        with:\n          workflow-id: deploy.yml')}`,
    },
    {
      form: 'text that is not YAML and no affected-range step',
      text: 'jobs: { # tested-tags\n',
    },
  ],
  ({ form, text }) =>
    test(`a workflow with ${form} stays, with no next step`, () => {
      const tree = generatorTree();
      tree.write(deployPath, text);

      const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

      assert.equal(generatedFile(tree, deployPath), text);
      assert.deepEqual(nextSteps, []);
    }),
);

test('a repo with no workflow gets no change', () => {
  const tree = generatorTree();
  const before = changes(tree);

  const { nextSteps } = deleteTestedTagsFromAffectedRange(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});
