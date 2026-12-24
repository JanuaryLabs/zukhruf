import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { input, nextFrame, press, typeInto } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('owner mode does not close on commit, ignores a commit and an Escape while saving with focus on the read-only field, and focuses the input again when saving ends with the edit open', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const commits: string[] = [];
  const editingChanges: boolean[] = [];
  await using root = dom.createRoot();
  const render = (saving: boolean) =>
    act(async () => {
      root.render(
        createElement(Editable, {
          value: 'Draft',
          editing: true,
          saving,
          onEditingChange: (editing: boolean) => {
            editingChanges.push(editing);
          },
          onValueCommit: (next: string) => {
            commits.push(next);
          },
          children: createElement(Editable.Input, { 'aria-label': 'Title' }),
        }),
      );
    });
  await render(false);
  await act(nextFrame);

  // Act
  await act(async () => typeInto(input(), 'Changed'));
  await act(async () => press(input(), 'Enter'));
  const openAfterCommit = document.querySelector('input') !== null;
  await render(true);
  const whileSaving = {
    readOnly: input().readOnly,
    busy: input().getAttribute('aria-busy'),
    focused: document.activeElement === input(),
  };
  await act(async () => press(input(), 'Enter'));
  await act(async () => press(input(), 'Escape'));
  await act(async () => input().blur());
  await render(false);

  // Assert
  assert.equal(openAfterCommit, true);
  assert.deepEqual(whileSaving, {
    readOnly: true,
    busy: 'true',
    focused: true,
  });
  assert.deepEqual(commits, ['Changed']);
  assert.deepEqual(editingChanges, []);
  assert.equal(document.activeElement, input());
});
