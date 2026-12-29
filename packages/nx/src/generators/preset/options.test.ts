import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { parseJson, updateJson } from '@nx/devkit';
import { validateOptsAgainstSchema } from 'nx/src/utils/params';

import { test } from '@zukhruf/parameterized-test';

import { readKeys, readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import presetGenerator from './generator.ts';

test('the preset passes the license, the holder and the push switch to init', async () => {
  const tree = generatorTree();
  // nx new writes "license": "MIT" whatever the repo's license is.
  updateJson(tree, 'package.json', (json: object) => ({
    ...json,
    license: 'MIT',
  }));

  await presetGenerator(tree, {
    name: 'acme',
    license: 'Apache-2.0',
    copyrightHolder: 'Acme Ltd',
    repository: 'https://github.com/acme/source',
    agentsMayPush: true,
  });

  assert.equal(readManifest(tree, 'package.json').license, 'Apache-2.0');
  assert.match(
    tree.read('LICENSE', 'utf-8') ?? '',
    new RegExp(`\\n {3}Copyright ${new Date().getUTCFullYear()} Acme Ltd\\n`),
  );
  assert.deepEqual(readKeys(tree, '.claude/settings.json'), {
    env: { SHARED_CHECKOUT: '1' },
    permissions: { allow: ['Bash(git commit:*)', 'Bash(git push:*)'] },
  });
});

test('the preset with no push switch writes no .claude/settings.json', async () => {
  const tree = generatorTree();

  await presetGenerator(tree, {
    name: 'acme',
    license: 'MIT',
    copyrightHolder: 'Acme Ltd',
    repository: 'https://github.com/acme/source',
  });

  assert.equal(tree.exists('.claude/settings.json'), false);
  assert.match(tree.read('LICENSE', 'utf-8') ?? '', /^MIT License\n/);
});

async function readSchema(generator: 'preset' | 'init') {
  return parseJson<Parameters<typeof validateOptsAgainstSchema>[1]>(
    await readFile(
      new URL(`../${generator}/schema.json`, import.meta.url),
      'utf-8',
    ),
  );
}

test('the preset schema refuses {"name":"acme","license":"MIT","copyrightHolder":"Acme Ltd","repository":"https://gitlab.com/acme/source"}', async () => {
  const options = {
    name: 'acme',
    license: 'MIT',
    copyrightHolder: 'Acme Ltd',
    repository: 'https://gitlab.com/acme/source',
  };
  const schema = await readSchema('preset');

  assert.throws(() => validateOptsAgainstSchema(options, schema), {
    // nx's SchemaError is no Error, so only its message can match.
    message: /'repository' does not match the schema/,
  });
});
