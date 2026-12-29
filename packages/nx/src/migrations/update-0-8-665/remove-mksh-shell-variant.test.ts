import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../testing/generator-tree.ts';
import removeMkshShellVariant from './remove-mksh-shell-variant.ts';

const prefix = 'remove-mksh-shell-variant:';

const guard = `import { type ShellVariant, ShellParser } from '@zukhruf/shell';

const PIPEFAIL_SHELLS = new Set(['bash', 'zsh', 'ksh', 'mksh', 'sh', 'dash']);

// How each shell reads the exit code of a pipeline's first command; sh (dash) has no way.
const FIRST_STATUS: Record<ShellVariant, string | null> = {
  zsh: '\${pipestatus[1]}',
  bash: '\${PIPESTATUS[0]}',
  mksh: '\${PIPESTATUS[0]}',
  posix: null,
};

export const parser = { ShellParser, FIRST_STATUS, PIPEFAIL_SHELLS };
`;

test('the mksh key of a Record<ShellVariant, …> goes, and a program name mksh in a set stays, named in a next step with its line', () => {
  const tree = generatorTree();
  const path = 'apps/guard/src/shell-traps.ts';
  tree.write(path, guard);

  const { nextSteps } = removeMkshShellVariant(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    guard.replace("  mksh: '${PIPESTATUS[0]}',\n", ''),
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:9 drops mksh from a Record<ShellVariant, …>, since @zukhruf/shell's ShellVariant has no 'mksh'`,
    `${prefix} ${path}:3 names 'mksh', which @zukhruf/shell's ShellVariant no longer has and its walk reads as a shell it does not read, so it stays; check it by hand.`,
  ]);
});
