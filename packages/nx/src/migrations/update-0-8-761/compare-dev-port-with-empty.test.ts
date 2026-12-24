import assert from 'node:assert/strict';
import { test } from 'node:test';

import reactAppGenerator from '../../generators/react-app/generator.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import compareDevPortWithEmpty from './compare-dev-port-with-empty.ts';

const path = 'apps/web/vite.config.ts';
const todaysPort = /^ {6}port:\n {8}underPortless [^,]+: (\d+),\n/m;
const formerPort = (port: number) =>
  `      port: underPortless && process.env.PORT ? Number(process.env.PORT) : ${port},\n`;

test('a web app gets the port lines that react-app writes now, and a second run changes nothing', async () => {
  const tree = generatorTree();
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const today = generatedFile(tree, path);
  assert.match(today, todaysPort);
  tree.write(path, today.replace(todaysPort, formerPort(5173)));
  assert.notEqual(generatedFile(tree, path), today);

  await compareDevPortWithEmpty(tree);

  assert.equal(generatedFile(tree, path), today);
  const migrated = changes(tree);
  await compareDevPortWithEmpty(tree);
  assert.deepEqual(changes(tree), migrated);
});

test('the port that a person chose stays', async () => {
  const tree = generatorTree();
  await reactAppGenerator(tree, { directory: 'apps/web' });
  const today = generatedFile(tree, path);
  tree.write(path, today.replace(todaysPort, formerPort(5180)));

  await compareDevPortWithEmpty(tree);

  assert.equal(
    generatedFile(tree, path),
    today.replace(todaysPort, (lines) => lines.replace('5173', '5180')),
  );
});
