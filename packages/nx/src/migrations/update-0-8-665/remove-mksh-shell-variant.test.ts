import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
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

test('the mksh key of a Record<ShellVariant, …> goes, and a program name mksh in a set stays, logged with its line', async () => {
  const tree = generatorTree();
  const path = 'apps/guard/src/shell-traps.ts';
  tree.write(path, guard);

  const logs = await captureLogs(() => removeMkshShellVariant(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    guard.replace("  mksh: '${PIPESTATUS[0]}',\n", ''),
  );
  assert.deepEqual(logs.info, [
    [
      `${prefix} ${path}:9 drops mksh from a Record<ShellVariant, …>, since @zukhruf/shell's ShellVariant has no 'mksh'`,
    ],
  ]);
  assert.deepEqual(logs.warn, [
    [
      `${prefix} ${path}:3 names 'mksh', which @zukhruf/shell's ShellVariant no longer has and its walk reads as a shell it does not read, so it stays; check it by hand.`,
    ],
  ]);
});

void test.each(
  [
    [
      'a satisfies of the record under an alias, as const',
      `import type { ShellVariant as Variant } from '@zukhruf/shell';

export const first = {
  bash: 1,
  posix: 2,
  zsh: 3,
  // mksh counts from one too.
  'mksh': 4,
} as const satisfies Record<Variant, number>;
`,
      `import type { ShellVariant as Variant } from '@zukhruf/shell';

export const first = {
  bash: 1,
  posix: 2,
  zsh: 3,
} as const satisfies Record<Variant, number>;
`,
    ],
    [
      'a record of a namespace import on one line, mksh last',
      `import * as shell from '@zukhruf/shell';

const first: Record<shell.ShellVariant, number> = { bash: 1, posix: 2, zsh: 3, mksh: 4 };
`,
      `import * as shell from '@zukhruf/shell';

const first: Record<shell.ShellVariant, number> = { bash: 1, posix: 2, zsh: 3 };
`,
    ],
    [
      'a class property typed as the record',
      `import type { ShellVariant } from '@zukhruf/shell';

export class Shells {
  readonly first: Record<ShellVariant, number> = {
    mksh: 4, // the same as bash
    bash: 1,
    posix: 2,
    zsh: 3,
  };
}
`,
      `import type { ShellVariant } from '@zukhruf/shell';

export class Shells {
  readonly first: Record<ShellVariant, number> = {
    bash: 1,
    posix: 2,
    zsh: 3,
  };
}
`,
    ],
  ] as const,
  ([shape, before, after]) =>
    test(`removes the mksh key of ${shape}`, async () => {
      const tree = generatorTree();
      const path = 'libs/shells/src/shells.ts';
      tree.write(path, before);

      const logs = await captureLogs(() => removeMkshShellVariant(tree));

      assert.deepEqual(
        [tree.read(path, 'utf8'), logs.info.length, logs.warn],
        [after, 1, []],
      );
    }),
);

void test.each(
  [
    [
      'a variant passed to the parser and one typed as ShellVariant',
      `import { type ShellVariant, ShellParser } from '@zukhruf/shell';

const variant: ShellVariant = 'mksh';
export const line = new ShellParser().parse('ls', 'mksh');
export const shells = { mksh: variant };
`,
      ['3', '4', '5'],
    ],
    [
      'a Record of another key type that names mksh',
      `import type { ShellVariant } from '@zukhruf/shell';

export const first: Record<string, ShellVariant> = { mksh: 'bash' };
`,
      ['3'],
    ],
  ] as const,
  ([shape, text, lines]) =>
    test(`leaves ${shape} as it is and logs each mksh with its line`, async () => {
      const tree = generatorTree();
      const path = 'libs/shells/src/shells.ts';
      tree.write(path, text);

      const logs = await captureLogs(() => removeMkshShellVariant(tree));

      assert.deepEqual(
        [
          tree.read(path, 'utf8'),
          logs.info,
          logs.warn.map(([message]) =>
            String(message).replace(/^.*?:(\d+) names .*$/, '$1'),
          ),
        ],
        [text, [], lines],
      );
    }),
);

test('a file that does not import @zukhruf/shell keeps its record of another ShellVariant and logs nothing', async () => {
  const tree = generatorTree();
  const path = 'libs/shells/src/shells.ts';
  const text = `import type { ShellVariant } from './variants.ts';

export const first: Record<ShellVariant, number> = { bash: 1, mksh: 4 };
export const shells = new Set(['ksh', 'mksh']);
`;
  tree.write(path, text);

  const logs = await captureLogs(() => removeMkshShellVariant(tree));

  assert.deepEqual(
    [tree.read(path, 'utf8'), logs.info, logs.warn],
    [text, [], []],
  );
});
