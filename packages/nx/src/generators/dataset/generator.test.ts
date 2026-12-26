import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, writeJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { DatasetCard } from '@zukhruf/hugging-face';

import { datasetCheck } from '../../testing/dataset-check.ts';
import { readKeys, readNxJson } from '../../testing/generated-json.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import datasetGenerator from './generator.ts';

// The project folder that the generator wrote into the Tree, on disk, as
// the dataset target reads it.
function onDisk(tree: Tree, projectRoot: string) {
  const files = Object.fromEntries(
    [...changes(tree)].flatMap(([path, content]) =>
      content === undefined || !path.startsWith(`${projectRoot}/`)
        ? []
        : [[path.slice(projectRoot.length + 1), content]],
    ),
  );
  return new TemporaryFiles().directory('dataset-', { files });
}

test('a dataset project tagged type:dataset whose card names an empty JSONL file for each of the train, validation and test splits', async () => {
  const tree = generatorTree();

  await datasetGenerator(tree, { name: 'pages' });

  assert.deepEqual(readKeys(tree, 'packages/pages-dataset/project.json'), {
    name: 'pages-dataset',
    $schema: '../../node_modules/nx/schemas/project-schema.json',
    projectType: 'library',
    tags: ['type:dataset'],
  });
  const card = DatasetCard.parse(
    'README.md',
    tree.read('packages/pages-dataset/README.md', 'utf-8') ?? '',
  );
  assert.deepEqual(
    card.configs.map(({ name }) => name),
    ['pages'],
  );
  assert.deepEqual(
    card.config('pages')?.patterns,
    new Map([
      ['train', ['data/train.jsonl']],
      ['validation', ['data/validation.jsonl']],
      ['test', ['data/test.jsonl']],
    ]),
  );
  assert.deepEqual(
    ['train', 'validation', 'test'].map((split) =>
      tree.read(`packages/pages-dataset/data/${split}.jsonl`, 'utf-8'),
    ),
    ['', '', ''],
  );
  assert.ok(readNxJson(tree).plugins.includes('@zukhruf/nx/dataset'));
});

test('the dataset check passes on the folder that it writes', async () => {
  const tree = generatorTree();

  await datasetGenerator(tree, { name: 'pages' });
  await using folder = await onDisk(tree, 'packages/pages-dataset');

  assert.deepEqual(await datasetCheck(folder.path), {
    exitCode: 0,
    lines: [],
  });
});

test('the splits, the config, the folder and more tags come from the options', async () => {
  const tree = generatorTree();

  await datasetGenerator(tree, {
    name: 'offers',
    directory: 'datasets/offers',
    config: 'held_out',
    splits: 'tune, confirm',
    tags: 'scope:evals, type:dataset',
  });
  await using folder = await onDisk(tree, 'datasets/offers');

  assert.deepEqual(readKeys(tree, 'datasets/offers/project.json').tags, [
    'type:dataset',
    'scope:evals',
  ]);
  const card = DatasetCard.parse(
    'README.md',
    tree.read('datasets/offers/README.md', 'utf-8') ?? '',
  );
  assert.deepEqual(
    card.config('held_out')?.patterns,
    new Map([
      ['tune', ['data/tune.jsonl']],
      ['confirm', ['data/confirm.jsonl']],
    ]),
  );
  assert.deepEqual(await datasetCheck(folder.path), {
    exitCode: 0,
    lines: [],
  });
});

test('a second run keeps the project as it is', async () => {
  const tree = generatorTree();
  await datasetGenerator(tree, { name: 'pages' });
  tree.write('packages/pages-dataset/data/train.jsonl', '{"id":1}\n');

  await datasetGenerator(tree, { name: 'pages', splits: 'train' });

  assert.equal(
    tree.read('packages/pages-dataset/data/train.jsonl', 'utf-8'),
    '{"id":1}\n',
  );
  assert.ok(tree.exists('packages/pages-dataset/data/test.jsonl'));
});

test('it refuses a folder that holds another project', async () => {
  const tree = generatorTree();
  writeJson(tree, 'packages/pages-dataset/project.json', { name: 'other' });

  await assert.rejects(datasetGenerator(tree, { name: 'pages' }), {
    message: 'packages/pages-dataset already belongs to other.',
  });
});

test('it refuses a split name that Hugging Face datasets refuses', async () => {
  const tree = generatorTree();

  await assert.rejects(
    datasetGenerator(tree, { name: 'pages', splits: 'train,held-out' }),
    {
      name: 'RangeError',
      message: `parse would refuse the new card: The config "pages" of README.md has the split 'held-out', which datasets does not take as the name of a split: a name is words of letters, digits and underscores, joined by dots`,
    },
  );
});

test('it refuses a name that already ends in dataset', async () => {
  const tree = generatorTree();

  await assert.rejects(datasetGenerator(tree, { name: 'pages-dataset' }), {
    message: /already ends in dataset; .* give "pages"/,
  });
});
