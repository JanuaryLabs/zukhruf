import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('the buttons show Cancel by default and the labels that the caller gives', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, ConfirmDialog } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  const labels = async (given: {
    confirmLabel: string;
    cancelLabel?: string;
  }) => {
    await act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(ConfirmDialog, {
            open: true,
            onOpenChange: () => undefined,
            title: 'Delete vendor?',
            description: 'Linked invoices are kept.',
            onConfirm: () => undefined,
            ...given,
          }),
        }),
      );
    });
    return [...document.querySelectorAll('[role="alertdialog"] button')].map(
      (button) => button.textContent,
    );
  };

  // Act
  const byDefault = await labels({ confirmLabel: 'Delete' });
  const given = await labels({ confirmLabel: 'Archive', cancelLabel: 'Keep' });

  // Assert
  assert.deepEqual(byDefault, ['Cancel', 'Delete']);
  assert.deepEqual(given, ['Keep', 'Archive']);
});
