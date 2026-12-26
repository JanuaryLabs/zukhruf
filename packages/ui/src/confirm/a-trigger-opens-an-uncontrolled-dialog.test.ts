import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { nextFrame } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('a trigger opens an uncontrolled Confirm, and Cancel closes it', async () => {
  // Arrange
  await using dom = await reactDom();
  const { AlertDialog } = await import('@base-ui/react/alert-dialog');
  const { ClockProvider, Confirm } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(
          Confirm,
          null,
          createElement(AlertDialog.Trigger, { id: 'trigger' }, 'Delete…'),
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
  const click = async (selector: string) => {
    await act(async () =>
      document.querySelector<HTMLButtonElement>(selector)?.click(),
    );
    for (let frame = 0; frame < 3; frame++) await act(nextFrame);
    return document.querySelector('[role="alertdialog"][data-open]') !== null;
  };

  // Act
  const afterTrigger = await click('#trigger');
  const afterCancel = await click('#cancel');

  // Assert
  assert.deepEqual(
    { afterTrigger, afterCancel },
    { afterTrigger: true, afterCancel: false },
  );
});
