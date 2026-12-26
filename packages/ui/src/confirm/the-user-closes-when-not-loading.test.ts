import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { nextFrame, press } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('when not loading, Escape and Cancel each close the dialog with one onOpenChange(false)', async () => {
  // Arrange
  await using dom = await reactDom();
  const { AlertDialog } = await import('@base-ui/react/alert-dialog');
  const { ClockProvider, Confirm } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  const closeWith = async (key: string, close: (popup: Element) => void) => {
    const changes: boolean[] = [];
    await act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(
            Confirm,
            {
              key,
              defaultOpen: true,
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
                createElement(Confirm.Cancel, { id: 'cancel' }, 'Keep'),
              ),
            ),
          ),
        }),
      );
    });
    const popup = document.querySelector('[role="alertdialog"]');
    assert.ok(popup);
    await act(async () => close(popup));
    for (let frame = 0; frame < 3; frame++) await act(nextFrame);
    return {
      changes,
      open: document.querySelector('[role="alertdialog"][data-open]') !== null,
    };
  };

  // Act
  const escape = await closeWith('escape', (popup) => press(popup, 'Escape'));
  const cancel = await closeWith('cancel', (popup) =>
    popup.querySelector<HTMLButtonElement>('#cancel')?.click(),
  );

  // Assert
  assert.deepEqual(
    { escape, cancel },
    {
      escape: { changes: [false], open: false },
      cancel: { changes: [false], open: false },
    },
  );
});
