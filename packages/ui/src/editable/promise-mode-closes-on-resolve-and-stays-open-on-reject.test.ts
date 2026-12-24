import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement } from 'react';

import { input, nextFrame, press, typeInto } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('promise mode closes the edit when the save resolves and stays open with the draft and focus when it rejects, keeping focus on the read-only field while it saves', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const saves: PromiseWithResolvers<void>[] = [];
  const editingChanges: boolean[] = [];
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(Editable, {
        value: 'Draft',
        defaultEditing: true,
        onEditingChange: (editing: boolean) => {
          editingChanges.push(editing);
        },
        onValueCommit: () => {
          const save: PromiseWithResolvers<void> = Promise.withResolvers();
          saves.push(save);
          return save.promise;
        },
        children: createElement(Editable.Input, { 'aria-label': 'Title' }),
      }),
    );
  });
  await act(nextFrame);

  // Act
  await act(async () => typeInto(input(), 'Refused'));
  await act(async () => press(input(), 'Enter'));
  const whileSaving = {
    readOnly: input().readOnly,
    busy: input().getAttribute('aria-busy'),
    focused: document.activeElement === input(),
  };
  await act(async () => saves[0]?.reject(new Error('taken')));
  const afterReject = {
    open: document.querySelector('input') !== null,
    draft: input().value,
    focused: document.activeElement === input(),
    readOnly: input().readOnly,
  };
  await act(nextFrame);
  await act(async () => typeInto(input(), 'Accepted'));
  await act(async () => press(input(), 'Enter'));
  await act(async () => saves[1]?.resolve());

  // Assert
  assert.deepEqual(whileSaving, {
    readOnly: true,
    busy: 'true',
    focused: true,
  });
  assert.deepEqual(afterReject, {
    open: true,
    draft: 'Refused',
    focused: true,
    readOnly: false,
  });
  assert.equal(document.querySelector('input'), null);
  assert.deepEqual(editingChanges, [false]);
});
