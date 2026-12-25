import assert from 'node:assert/strict';
import { utimes, writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { parsedFile } from './parsed-file.ts';

// A whole second, which a double holds exactly, so the file gets back the same
// write time to the nanosecond.
const KEPT_TIME = new Date('2026-01-01T00:00:00Z');

test('an edit that keeps the size and gives back the write time gives the value of the new text', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({ 'a.ts': 'one;' });
  const file = workspace.path('a.ts');
  await utimes(file, KEPT_TIME, KEPT_TIME);
  const text = parsedFile((source) => source.text);
  const before = text(file);

  // Act
  await writeFile(file, 'two;');
  await utimes(file, KEPT_TIME, KEPT_TIME);
  const after = text(file);

  // Assert
  assert.deepEqual([before, after], ['one;', 'two;']);
});

test('an unchanged file is parsed once', async (t) => {
  // Arrange
  await using workspace = await fixtureWorkspace({ 'a.ts': 'one;' });
  const file = workspace.path('a.ts');
  const derive = t.mock.fn((source: { text: string }) => source.text);
  const text = parsedFile(derive);

  // Act
  const values = [text(file), text(file)];

  // Assert
  assert.deepEqual(values, ['one;', 'one;']);
  assert.equal(derive.mock.callCount(), 1);
});
