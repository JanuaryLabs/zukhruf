import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { nextFrame, press } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('while loading, Escape and Cancel leave an uncontrolled dialog open and do not call onOpenChange', async () => {
  // Arrange: an uncontrolled dialog, so nothing but the refusal holds it open.
  await using dom = await reactDom();
  const { AlertDialog } = await import('@base-ui/react/alert-dialog');
  const { ClockProvider, Confirm } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  const changes: boolean[] = [];
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(
          Confirm,
          {
            defaultOpen: true,
            loading: true,
            onOpenChange: (open) => {
              changes.push(open);
            },
          },
          createElement(
            AlertDialog.Portal,
            null,
            createElement(
              AlertDialog.Popup,
              null,
              createElement(AlertDialog.Title, null, 'Delete vendor?'),
              createElement(Confirm.Cancel, { id: 'cancel' }, 'Cancel'),
              createElement(Confirm.Action, null, 'Delete'),
            ),
          ),
        ),
      }),
    );
  });
  const popup = document.querySelector('[role="alertdialog"]');
  const cancel = document.querySelector<HTMLButtonElement>('#cancel');
  assert.ok(popup);
  assert.ok(cancel);
  const isOpen = () => popup.isConnected && popup.hasAttribute('data-open');

  // Act
  await act(async () => press(popup, 'Escape'));
  await act(nextFrame);
  const afterEscape = isOpen();
  await act(async () => cancel.click());
  await act(nextFrame);
  const afterCancel = isOpen();

  // Assert
  assert.deepEqual(
    { afterEscape, afterCancel, cancelDisabled: cancel.disabled, changes },
    {
      afterEscape: true,
      afterCancel: true,
      cancelDisabled: true,
      changes: [],
    },
  );
});
