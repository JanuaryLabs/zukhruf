import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  changes,
  generatedFile,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import proveLintAndTypecheckBeforePush from './prove-lint-and-typecheck-before-push.ts';

const path = '.husky/pre-push.ts';

const stays = (targets: string): string =>
  `prove-lint-and-typecheck-before-push: ${path} stays, since the migration finds no place for ${targets} in a new Build({ targets: […] }) of @zukhruf/git-hooks that runs 'build'; add what its Builds lack by hand, or a bump that breaks the lint or the typecheck can reach the remote (ADR 0033).`;

test('the hook that init wrote before becomes the one that it writes now, and a second run changes nothing', async () => {
  const tree = await initializedTree();
  const today = generatedFile(tree, path);
  const older = today.replace(
    "['lint', 'typecheck', 'build', 'api-report']",
    "['build', 'api-report']",
  );
  assert.notEqual(older, today);
  tree.write(path, older);

  const { nextSteps } = await proveLintAndTypecheckBeforePush(tree);

  assert.equal(tree.read(path, 'utf8'), today);
  assert.deepEqual(nextSteps, [
    `prove-lint-and-typecheck-before-push: ${path} builds 'lint', 'typecheck'`,
  ]);
  const second = await proveLintAndTypecheckBeforePush(tree);
  assert.equal(tree.read(path, 'utf8'), today);
  assert.deepEqual(second.nextSteps, []);
});

void test.each(
  [
    {
      name: 'a Build with no options',
      steps: 'new Build()',
      proven: "new Build({ targets: ['lint', 'typecheck', 'build'] })",
      added: "'lint', 'typecheck'",
    },
    {
      name: 'a Build with no parentheses',
      steps: 'new Build',
      proven: "new Build({ targets: ['lint', 'typecheck', 'build'] })",
      added: "'lint', 'typecheck'",
    },
    {
      name: 'a Build that names no targets',
      steps: 'new Build({ parallel: 1 })',
      proven:
        "\n  new Build({ targets: ['lint', 'typecheck', 'build'], parallel: 1 }),\n",
      added: "'lint', 'typecheck'",
    },
    {
      name: 'a Build with a lint',
      steps: "new Build({ targets: ['build', 'lint', 'test'] })",
      proven: "new Build({ targets: ['typecheck', 'build', 'lint', 'test'] })",
      added: "'typecheck'",
    },
    {
      name: 'a Build with a typecheck, under a quoted key',
      steps: "new Build({ 'targets': ['build', 'typecheck'] })",
      proven: "new Build({ targets: ['lint', 'build', 'typecheck'] })",
      added: "'lint'",
    },
    {
      name: 'a Build of another target before the one that builds',
      steps: "new Build({ targets: ['check'] }), new Build({ parallel: 1 })",
      proven:
        "\n  new Build({ targets: ['check'] }),\n  new Build({ targets: ['lint', 'typecheck', 'build'], parallel: 1 }),\n",
      added: "'lint', 'typecheck'",
    },
  ],
  ({ name, steps, proven, added }) =>
    test(`${name} gets the targets that the hook lacks`, async () => {
      const tree = await initializedTree();
      const hook = (text: string) =>
        `import { Build, prePush } from '@zukhruf/git-hooks';\n\nawait prePush([${text}]);\n`;
      tree.write(path, hook(steps));

      const { nextSteps } = await proveLintAndTypecheckBeforePush(tree);

      assert.equal(tree.read(path, 'utf8'), hook(proven));
      assert.deepEqual(nextSteps, [
        `prove-lint-and-typecheck-before-push: ${path} builds ${added}`,
      ]);
    }),
);

test('a Build that the hook imports under another name gets the targets', async () => {
  const tree = await initializedTree();
  tree.write(
    path,
    `import { Build as Prove, prePush } from '@zukhruf/git-hooks';

await prePush([new Prove()]);
`,
  );

  await proveLintAndTypecheckBeforePush(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { Build as Prove, prePush } from '@zukhruf/git-hooks';

await prePush([new Prove({ targets: ['lint', 'typecheck', 'build'] })]);
`,
  );
});

void test.each(
  [
    {
      name: 'targets in a variable',
      hook: `import { Build, prePush } from '@zukhruf/git-hooks';
const targets = ['build'];
await prePush([new Build({ targets })]);
`,
      missing: "'lint', 'typecheck'",
    },
    {
      name: 'options in a spread',
      hook: `import { Build, prePush } from '@zukhruf/git-hooks';
const options = { targets: ['build'] };
await prePush([new Build({ ...options })]);
`,
      missing: "'lint', 'typecheck'",
    },
    {
      name: 'targets under a computed key',
      hook: `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build({ ['targets']: ['build'] })]);
`,
      missing: "'lint', 'typecheck'",
    },
    {
      name: 'options in a variable',
      hook: `import { Build, prePush } from '@zukhruf/git-hooks';
const options = { targets: ['build'] };
await prePush([new Build(options)]);
`,
      missing: "'lint', 'typecheck'",
    },
    {
      name: 'a target in a variable',
      hook: `import { Build, prePush } from '@zukhruf/git-hooks';
const more = 'lint';
await prePush([new Build({ targets: ['build', more] })]);
`,
      missing: "'lint', 'typecheck'",
    },
    {
      name: 'an unread Build beside the one that builds',
      hook: `import { Build, prePush } from '@zukhruf/git-hooks';
const checks = ['lint'];
await prePush([new Build({ targets: checks }), new Build()]);
`,
      missing: "'lint', 'typecheck'",
    },
    {
      name: 'no Build that runs build',
      hook: `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build({ targets: ['lint'] })]);
`,
      missing: "'typecheck'",
    },
    {
      name: 'a Build of another module',
      hook: `import { prePush } from '@zukhruf/git-hooks';
import { Build } from './build.ts';
await prePush([new Build()]);
`,
      missing: "'lint', 'typecheck'",
    },
    {
      name: 'no Build',
      hook: `import { MergeUpstream, prePush } from '@zukhruf/git-hooks';
await prePush([new MergeUpstream()]);
`,
      missing: "'lint', 'typecheck'",
    },
  ],
  ({ name, hook, missing }) =>
    test(`a hook with ${name} stays, with a next step`, async () => {
      const tree = generatorTree();
      tree.write(path, hook);

      const { nextSteps } = await proveLintAndTypecheckBeforePush(tree);

      assert.equal(tree.read(path, 'utf8'), hook);
      assert.deepEqual(nextSteps, [stays(missing)]);
    }),
);

test('a hook whose Builds name both targets, in any order and in two steps, stays with no next step', async () => {
  const tree = generatorTree();
  const hook = `import { Build, prePush } from '@zukhruf/git-hooks';
await prePush([new Build({ targets: ['typecheck'] }), new Build({ targets: ['build', 'lint'] })]);
`;
  tree.write(path, hook);

  const { nextSteps } = await proveLintAndTypecheckBeforePush(tree);

  assert.equal(tree.read(path, 'utf8'), hook);
  assert.deepEqual(nextSteps, []);
});

test('a workspace with no pre-push hook gets none', async () => {
  const tree = generatorTree();
  const before = changes(tree);

  const { nextSteps } = await proveLintAndTypecheckBeforePush(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});
