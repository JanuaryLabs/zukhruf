import './temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

import { workspaceRoot } from '@nx/devkit';

test('Nx reads its workspace root from a temporary folder, not from the repository of the test', () => {
  assert.match(relative(workspaceRoot, import.meta.filename), /^\.\./);
  assert.equal(existsSync(join(workspaceRoot, 'packages')), false);
});
