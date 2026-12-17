import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DatasetCard } from './index.ts';

void test('a card parsed from empty front matter has no config, and writes no configs', () => {
  // Arrange
  const card = DatasetCard.parse('README.md', '---\n---\n');

  // Act
  const text = card.toString();

  // Assert
  assert.deepEqual(card.names(), []);
  assert.equal(text, '---\n---\n');
});

void test('toString leaves out an empty configs and keeps the other keys', () => {
  // Arrange
  const card = DatasetCard.parse(
    'README.md',
    '---\npretty_name: agent-backlog\nconfigs: []\n---\n# agent-backlog\n',
  );

  // Act
  const text = card.toString();

  // Assert
  assert.equal(text, '---\npretty_name: agent-backlog\n---\n# agent-backlog\n');
});

void test('toString then parse gives back the configs and the data files of each config', () => {
  // Arrange
  const card = DatasetCard.parse('README.md', '---\n---\n')
    .withSplit('history', 'train', 'item-history.jsonl')
    .withSplit('corpus', 'corpus', 'corpus.jsonl');

  // Act
  const reread = DatasetCard.parse('README.md', card.toString());

  // Assert
  assert.deepEqual(reread.names(), ['history', 'corpus']);
  assert.deepEqual(
    reread.dataFiles('history'),
    new Map([['train', ['item-history.jsonl']]]),
  );
  assert.deepEqual(
    reread.dataFiles('corpus'),
    new Map([['corpus', ['corpus.jsonl']]]),
  );
  assert.equal(reread.toString(), card.toString());
});
