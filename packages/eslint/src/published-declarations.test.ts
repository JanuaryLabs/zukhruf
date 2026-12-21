import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import manifest from '../package.json' with { type: 'json' };

const root = join(import.meta.dirname, '..');

/** The package of a bare specifier: `@scope/name` or `name`, without its subpath. */
function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return (
    specifier.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)
  ).join('/');
}

test('each package that the declarations of an export import is a dependency or a peer, so a host that installs @zukhruf/eslint can read its types', async () => {
  const declared = new Set([
    ...Object.keys(manifest.dependencies),
    ...Object.keys(manifest.peerDependencies),
  ]);
  const files = new Set(
    Object.values(manifest.exports).flatMap((entry) =>
      typeof entry === 'string' ? [] : [join(root, entry.types)],
    ),
  );
  const undeclared = new Set<string>();

  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const [, specifier] of text.matchAll(
      /(?:from\s*|import\()\s*['"]([^'"]+)['"]/g,
    )) {
      if (specifier === undefined || specifier.startsWith('node:')) continue;
      if (specifier.startsWith('.'))
        files.add(
          join(dirname(file), specifier.replace(/\.(?:js|ts)$/, '.d.ts')),
        );
      else if (!declared.has(packageName(specifier)))
        undeclared.add(
          `${packageName(specifier)} (${file.slice(root.length + 1)})`,
        );
    }
  }

  assert.deepEqual([...undeclared], []);
});
