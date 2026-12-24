import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { input, press, typeInto } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('Escape ends the edit with no commit, and a keydown listener on the document never sees it', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const commits: string[] = [];
  const seenByDocument: string[] = [];
  document.addEventListener('keydown', (event) => {
    seenByDocument.push(event.key);
  });
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(Editable, {
        value: 'Draft',
        defaultEditing: true,
        onValueCommit: async (next: string) => {
          commits.push(next);
        },
        children: createElement(Editable.Input, { 'aria-label': 'Title' }),
      }),
    );
  });
  await act(async () => typeInto(input(), 'Changed'));

  // Act
  await act(async () => press(input(), 'Escape'));

  // Assert
  assert.equal(document.querySelector('input'), null);
  assert.deepEqual(commits, []);
  assert.deepEqual(seenByDocument, []);
});
