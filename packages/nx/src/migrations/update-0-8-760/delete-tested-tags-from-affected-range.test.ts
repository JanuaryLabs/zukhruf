import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import deleteTestedTagsFromAffectedRange from './delete-tested-tags-from-affected-range.ts';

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

test('after an empty input alone in its with is gone, a second run changes nothing', () => {
  const tree = generatorTree();
  tree.write(deployPath, stepWith(generatedInput));
  deleteTestedTagsFromAffectedRange(tree);
  const first = changes(tree);

  const second = deleteTestedTagsFromAffectedRange(tree);

  assert.deepEqual(changes(tree), first);
  assert.deepEqual(second.nextSteps, []);
});

test('an input with an expression stays, with a next step that names its line after the edit above it, also on a second run', () => {
  const kept = `        with:
          tested-tags: \${{ vars.BASE_TAGS }}
`;
  const line = 11;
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
  assert.match(
    nextSteps[0] ?? '',
    /Decide whether that base is right for the step, then delete/,
  );
  assert.deepEqual(changes(tree), first);
  assert.deepEqual(second.nextSteps, nextSteps);
});

test('a step that reads its with through an alias of a map above the jobs stays, with a next step that names the line of the alias and of the input', () => {
  const text = `x-inputs: &inputs
  tested-tags: ''
${stepWith('        with: *inputs')}`;
  const line = 11;
  const alias = '*inputs';
  const inputLine = 2;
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
});

test('a step pinned to a sha keeps the input, with a next step that names its ref, beside a step at main that loses it', () => {
  const ref = '4d7e1a90c2b35f68de01a7b94c3f52e8d6a0b1c7';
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
