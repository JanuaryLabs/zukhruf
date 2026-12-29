import assert from 'node:assert/strict';
import { test } from 'node:test';

import { initializedTree } from '../../testing/generator-tree.ts';
import removeRootLintHookSteps from './remove-root-lint-hook-steps.ts';

const preCommitPath = '.husky/pre-commit.ts';

test('a pre-commit that runs WorkflowChecks and MarkdownChecks runs neither, and its other steps stay', async () => {
  const tree = await initializedTree();
  tree.write(
    preCommitPath,
    `#!/usr/bin/env node
import {
  DependencyChecks,
  Format,
  MarkdownChecks,
  Sync,
  WorkflowChecks,
  preCommit,
} from '@zukhruf/git-hooks';

await preCommit([
  new Sync(),
  new Format(),
  new DependencyChecks(),
  new WorkflowChecks(),
  new MarkdownChecks(),
]);
`,
  );

  const { nextSteps } = await removeRootLintHookSteps(tree);

  assert.equal(
    tree.read(preCommitPath, 'utf8'),
    `#!/usr/bin/env node
import { DependencyChecks, Format, Sync, preCommit } from '@zukhruf/git-hooks';

await preCommit([new Sync(), new Format(), new DependencyChecks()]);
`,
  );
  assert.deepEqual(nextSteps, [
    `remove-root-lint-hook-steps: ${preCommitPath} no longer runs new WorkflowChecks(), new MarkdownChecks(); the root project's lint lints those files (ADR 0035)`,
  ]);
});
