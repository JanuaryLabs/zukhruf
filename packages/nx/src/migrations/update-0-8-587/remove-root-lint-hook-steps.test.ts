import assert from 'node:assert/strict';
import { test } from 'node:test';

import { initializedTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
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

  const logs = await captureLogs(() => removeRootLintHookSteps(tree));

  assert.equal(
    tree.read(preCommitPath, 'utf8'),
    `#!/usr/bin/env node
import { DependencyChecks, Format, Sync, preCommit } from '@zukhruf/git-hooks';

await preCommit([new Sync(), new Format(), new DependencyChecks()]);
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `remove-root-lint-hook-steps: ${preCommitPath} no longer runs new WorkflowChecks(), new MarkdownChecks(); the root project's lint lints those files (ADR 0035)`,
    ],
  );
});

test('a pre-commit that runs only WorkflowChecks of them loses it, between its other steps', async () => {
  const tree = await initializedTree();
  tree.write(
    preCommitPath,
    `#!/usr/bin/env node
import { Format, WorkflowChecks, preCommit } from '@zukhruf/git-hooks';

await preCommit([new WorkflowChecks(), new Format()]);
`,
  );

  await captureLogs(() => removeRootLintHookSteps(tree));

  assert.equal(
    tree.read(preCommitPath, 'utf8'),
    `#!/usr/bin/env node
import { Format, preCommit } from '@zukhruf/git-hooks';

await preCommit([new Format()]);
`,
  );
});

test('an import of @zukhruf/git-hooks that names only the removed steps goes', async () => {
  const tree = await initializedTree();
  tree.write(
    preCommitPath,
    `#!/usr/bin/env node
import { Format, preCommit } from '@zukhruf/git-hooks';
import { MarkdownChecks } from '@zukhruf/git-hooks';

await preCommit([new Format(), new MarkdownChecks()]);
`,
  );

  await captureLogs(() => removeRootLintHookSteps(tree));

  assert.equal(
    tree.read(preCommitPath, 'utf8'),
    `#!/usr/bin/env node
import { Format, preCommit } from '@zukhruf/git-hooks';

await preCommit([new Format()]);
`,
  );
});

test('a pre-commit that runs neither step stays as it is and nothing is logged', async () => {
  const tree = await initializedTree();
  const hook = `#!/usr/bin/env node
import { Format, preCommit } from '@zukhruf/git-hooks';

await preCommit([new Format()]);
`;
  tree.write(preCommitPath, hook);

  const logs = await captureLogs(() => removeRootLintHookSteps(tree));

  assert.equal(tree.read(preCommitPath, 'utf8'), hook);
  assert.equal(logs.info.length, 0);
  assert.equal(logs.warn.length, 0);
});

test('a repo with no .husky/pre-commit.ts gets none', async () => {
  const tree = await initializedTree();
  tree.delete(preCommitPath);

  await captureLogs(() => removeRootLintHookSteps(tree));

  assert.equal(tree.exists(preCommitPath), false);
});
