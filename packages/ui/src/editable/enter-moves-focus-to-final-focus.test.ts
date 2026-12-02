import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement, createRef } from 'react';

import { input, nextFrame, press, typeInto } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('focus goes to finalFocus when Enter ends the edit, stays on a button the user blurred onto, and saving while open never moves it there', async () => {
  // Arrange
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const row = document.body.appendChild(document.createElement('a'));
  row.href = '#row';
  const other = document.body.appendChild(document.createElement('button'));
  const finalFocus = createRef<HTMLElement>();
  finalFocus.current = row;
  await using root = dom.createRoot();
  const render = (editing: boolean, saving: boolean) =>
    act(async () => {
      root.render(
        createElement(Editable, {
          value: 'Draft',
          editing,
          saving,
          finalFocus,
          onEditingChange: () => undefined,
          onValueCommit: () => undefined,
          children: editing
            ? createElement(Editable.Input, { 'aria-label': 'Title' })
            : null,
        }),
      );
    });

  // Act: Enter commits, the owner saves and then closes.
  await render(true, false);
  await act(nextFrame);
  await act(async () => typeInto(input(), 'Changed'));
  await act(async () => press(input(), 'Enter'));
  await render(true, true);
  await act(async () => input().blur());
  await act(nextFrame);
  const focusWhileSaving = document.activeElement;
  await render(true, false);
  await act(nextFrame);
  await render(false, false);
  await act(nextFrame);
  const focusAfterEnter = document.activeElement;

  // Act: a blur onto another button commits, and the owner closes.
  await render(true, false);
  await act(nextFrame);
  await act(async () => typeInto(input(), 'Again'));
  await act(async () => other.focus());
  await render(false, false);
  await act(nextFrame);
  const focusAfterBlur = document.activeElement;

  // Assert
  assert.notEqual(focusWhileSaving, row);
  assert.equal(focusAfterEnter, row);
  assert.equal(focusAfterBlur, other);
});
