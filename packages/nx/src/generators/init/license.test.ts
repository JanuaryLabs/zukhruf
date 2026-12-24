import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';

import { parseJson, updateJson } from '@nx/devkit';

import { readManifest } from '../../testing/generated-json.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import initGenerator, { type InitOptions } from './generator.ts';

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

test('Apache-2.0 sets the root license and writes the Apache License 2.0 with the year and the holder', async () => {
  const tree = generatorTree();

  await initGenerator(tree, {
    license: 'Apache-2.0',
    copyrightHolder: 'Acme Ltd',
  });

  assert.equal(readManifest(tree, 'package.json').license, 'Apache-2.0');
  const text = tree.read('LICENSE', 'utf-8') ?? '';
  assert.match(
    text,
    /^\n {33}Apache License\n {27}Version 2\.0, January 2004\n/,
  );
  assert.match(text, new RegExp(`\\n {3}Copyright ${year} Acme Ltd\\n`));
  assert.match(text, /limitations under the License\.\n$/);
  assert.doesNotMatch(text, /\[yyyy\]|\[name of copyright owner\]/);
});

test('a LICENSE that is there stays as it is, and the root license changes', async () => {
  const tree = generatorTree();
  tree.write('LICENSE', 'Our own terms.\n');

  await initGenerator(tree, { license: 'MIT', copyrightHolder: 'Acme Ltd' });

  assert.equal(tree.read('LICENSE', 'utf-8'), 'Our own terms.\n');
  assert.equal(readManifest(tree, 'package.json').license, 'MIT');
});

test('with no license, init writes no LICENSE and leaves the root license as it is', async () => {
  const unlicensed = generatorTree();
  const isc = generatorTree();
  updateJson(isc, 'package.json', (json: object) => ({
    ...json,
    license: 'ISC',
  }));

  await initGenerator(unlicensed);
  await initGenerator(isc);

  assert.equal(unlicensed.exists('LICENSE'), false);
  assert.equal(readManifest(unlicensed, 'package.json').license, undefined);
  assert.equal(isc.exists('LICENSE'), false);
  assert.equal(readManifest(isc, 'package.json').license, 'ISC');
});

test('a second run with the same license changes nothing', async () => {
  const tree = generatorTree();
  await initGenerator(tree, { license: 'MIT', copyrightHolder: 'Acme Ltd' });
  const first = changes(tree);

  await initGenerator(tree, { license: 'MIT', copyrightHolder: 'Acme Ltd' });

  assert.deepEqual(changes(tree), first);
});

test('a holder with no license stops with an error and writes no LICENSE', async () => {
  const tree = generatorTree();

  await assert.rejects(
    // A command line can give one: the schema cannot ask for both or neither.
    initGenerator(
      tree,
      parseJson<InitOptions>('{ "copyrightHolder": "Acme Ltd" }'),
    ),
    /both --license and --copyrightHolder/,
  );
  assert.equal(tree.exists('LICENSE'), false);
});
