import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

const dist = join(import.meta.dirname, '..', 'dist');

/** Every import specifier of the built entry `entry` and of each built file it reaches through relative imports. */
async function reachedImports(entry: string): Promise<Set<string>> {
  const specifiers = new Set<string>();
  const visited = new Set<string>();
  const pending = [join(dist, entry)];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (visited.has(file)) continue;
    visited.add(file);
    const source = await readFile(file, 'utf8');
    for (const match of source.matchAll(
      /\b(?:from|import)\s*(?:\(\s*)?['"]([^'"]+)['"]/g,
    )) {
      const specifier = match[1] ?? '';
      if (specifier.startsWith('.')) {
        pending.push(join(dirname(file), specifier));
      } else {
        specifiers.add(specifier);
      }
    }
  }
  return specifiers;
}

void test.each(
  [
    {
      path: 'root',
      entry: 'index.js',
      allowed: ['@zukhruf/async', '@zukhruf/lease'],
    },
    {
      path: '/memory',
      entry: 'memory/index.js',
      allowed: ['@zukhruf/async', '@zukhruf/fencing', '@zukhruf/lease'],
    },
  ],
  ({ path, entry, allowed }) =>
    test(`the built ${path} entry and the built files it reaches import no package but ${allowed.join(', ')}`, async () => {
      // Act
      const specifiers = await reachedImports(entry);

      // Assert
      assert.deepEqual([...specifiers].sort(), allowed);
    }),
);

test('the built /socket entry imports the election, the file lock, the pipes and the rpc client that the root and /memory leave out', async () => {
  // Act
  const specifiers = await reachedImports('socket/index.js');

  // Assert
  assert.deepEqual(
    [
      '@zukhruf/election',
      '@zukhruf/fs',
      '@zukhruf/pipes',
      '@zukhruf/rpc',
    ].filter((specifier) => !specifiers.has(specifier)),
    [],
  );
});
