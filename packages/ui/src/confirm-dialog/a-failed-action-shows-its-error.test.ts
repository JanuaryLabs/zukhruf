import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { nextFrame } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('a failed action leaves the dialog open, with the focus on the action and the error in an alert', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, ConfirmDialog } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  const calls: string[] = [];
  const render = (state: { loading?: boolean; error?: string }) =>
    act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(ConfirmDialog, {
            open: true,
            onOpenChange: (open) => {
              calls.push(`onOpenChange(${String(open)})`);
            },
            title: 'Delete vendor?',
            description: 'Linked invoices are kept.',
            confirmLabel: 'Delete',
            onConfirm: () => {
              calls.push('onConfirm');
            },
            ...state,
          }),
        }),
      );
    });
  await render({});
  for (let frame = 0; frame < 3; frame++) await act(nextFrame);
  const action = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === 'Delete',
  );
  assert.ok(action);
  const alertBefore = document.querySelector('[role="alert"]');

  // Act: the user starts the action, it runs, and it fails.
  await act(async () => {
    action.focus();
    action.click();
  });
  await render({ loading: true });
  const canHoldFocus = !action.matches(':disabled');
  await render({ error: 'The vendor has open orders.' });
  for (let frame = 0; frame < 3; frame++) await act(nextFrame);

  // Assert
  const popup = document.querySelector('[role="alertdialog"][data-open]');
  assert.ok(popup, 'the dialog is open');
  assert.equal(alertBefore, null);
  assert.equal(
    popup.querySelector('[role="alert"]')?.textContent,
    'The vendor has open orders.',
  );
  assert.equal(document.activeElement, action);
  assert.equal(canHoldFocus, true);
  assert.deepEqual(calls, ['onConfirm']);
});
