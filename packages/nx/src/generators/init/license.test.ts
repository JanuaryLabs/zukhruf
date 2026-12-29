import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';

import { readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import initGenerator from './generator.ts';

const year = new Date().getUTCFullYear();

test('MIT sets the root license and writes the MIT LICENSE with the year and the holder', async () => {
  const tree = generatorTree();
  const zukhrufLicense = await readFile(
    resolve(import.meta.dirname, '..', '..', '..', '..', '..', 'LICENSE'),
    'utf-8',
  );

  await initGenerator(tree, { license: 'MIT', copyrightHolder: 'Acme Ltd' });

  assert.equal(readManifest(tree, 'package.json').license, 'MIT');
  assert.equal(
    tree.read('LICENSE', 'utf-8'),
    zukhrufLicense.replace(
      /^Copyright \(c\) .*$/m,
      `Copyright (c) ${year} Acme Ltd`,
    ),
  );
});

test('a LICENSE that is there stays as it is, and the root license changes', async () => {
  const tree = generatorTree();
  tree.write('LICENSE', 'Our own terms.\n');

  await initGenerator(tree, { license: 'MIT', copyrightHolder: 'Acme Ltd' });

  assert.equal(tree.read('LICENSE', 'utf-8'), 'Our own terms.\n');
  assert.equal(readManifest(tree, 'package.json').license, 'MIT');
});
