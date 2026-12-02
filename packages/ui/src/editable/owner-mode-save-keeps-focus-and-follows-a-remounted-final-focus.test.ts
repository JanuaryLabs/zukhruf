import assert from 'node:assert/strict';
import { test } from 'node:test';

import { act, createElement, createRef } from 'react';

import { input, nextFrame, press, typeInto } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('an owner-mode save keeps focus on the field while it saves, and when the owner closes and remounts finalFocus, focus is on the new element before any frame', async () => {
  // Arrange: a disabled control loses focus to the body in a browser (the
  // HTML focus fixup rule), so the field must stay enabled while it saves.
  await using dom = await reactDom();
  const { Editable } = await import('@zukhruf/ui');
  const finalFocus = createRef<HTMLAnchorElement>();
  await using root = dom.createRoot();
  const render = (editing: boolean, saving: boolean) =>
    act(async () => {
      root.render([
        // The owner renders a new row link when the edit closes.
        createElement(
          'a',
          {
            key: editing ? 'row-editing' : 'row-closed',
            ref: finalFocus,
            href: '#row',
          },
          'Row',
        ),
        createElement(Editable, {
          key: 'editable',
          value: 'Draft',
          editing,
          saving,
          finalFocus,
          onEditingChange: () => undefined,
          onValueCommit: () => undefined,
          children: createElement(Editable.Input, { 'aria-label': 'Title' }),
        }),
      ]);
    });
  await render(true, false);
  await act(nextFrame);
  const firstRow = document.querySelector('a');

  // Act
  await act(async () => typeInto(input(), 'Changed'));
  await act(async () => press(input(), 'Enter'));
  await render(true, true);
  await act(nextFrame);
  const field = input();
  const whileSaving = {
    focused: document.activeElement === field,
    disabled: field.disabled,
    busy: field.getAttribute('aria-busy'),
  };
  await render(false, false);
  const newRow = document.querySelector('a');
  const beforeFrame = document.activeElement === newRow;
  await act(nextFrame);
  await act(nextFrame);

  // Assert
  assert.notEqual(newRow, firstRow, 'the owner remounted the row link');
  assert.deepEqual(whileSaving, {
    focused: true,
    disabled: false,
    busy: 'true',
  });
  assert.equal(beforeFrame, true);
  assert.equal(document.activeElement, newRow);
});
