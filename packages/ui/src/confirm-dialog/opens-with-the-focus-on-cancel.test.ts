import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { type ReactNode, act, createElement } from 'react';

import { nextFrame } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('the dialog opens with the focus on Cancel, also when the description holds a link before it', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, ConfirmDialog } = await import('@zukhruf/ui');
  const clock = createClock();
  const focusAfterOpening = async (description: ReactNode) => {
    await using root = dom.createRoot();
    const render = (open: boolean) =>
      act(async () => {
        root.render(
          createElement(ClockProvider, {
            clock,
            children: createElement(ConfirmDialog, {
              open,
              onOpenChange: () => undefined,
              title: 'Delete vendor?',
              description,
              confirmLabel: 'Delete',
              onConfirm: () => undefined,
            }),
          }),
        );
      });
    await render(false);
    await render(true);
    for (let frame = 0; frame < 3; frame++) await act(nextFrame);
    return document.activeElement?.textContent;
  };

  // Act
  const withText = await focusAfterOpening('Linked invoices are kept.');
  const withLink = await focusAfterOpening(
    createElement('a', { href: '#invoices' }, 'Linked invoices'),
  );

  // Assert
  assert.deepEqual(
    { withText, withLink },
    { withText: 'Cancel', withLink: 'Cancel' },
  );
});
