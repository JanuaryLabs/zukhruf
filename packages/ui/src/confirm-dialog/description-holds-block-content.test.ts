import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a paragraph in the description is in no other paragraph, and it describes the dialog', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, ConfirmDialog } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();

  // Act
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(ConfirmDialog, {
          open: true,
          onOpenChange: () => undefined,
          title: 'Delete vendor?',
          description: createElement(
            'p',
            { id: 'block' },
            'Invoices are kept.',
          ),
          confirmLabel: 'Delete',
          onConfirm: () => undefined,
        }),
      }),
    );
  });

  // Assert
  const block = document.querySelector('#block');
  assert.ok(block);
  assert.equal(block.parentElement?.closest('p'), null);
  const describedBy = document
    .querySelector('[role="alertdialog"]')
    ?.getAttribute('aria-describedby');
  assert.equal(typeof describedBy, 'string');
  assert.equal(
    document.getElementById(String(describedBy))?.textContent,
    'Invoices are kept.',
  );
});
