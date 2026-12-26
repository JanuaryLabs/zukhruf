import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { nextFrame } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('a click on the action calls its onClick once and leaves an uncontrolled dialog open', async () => {
  // Arrange
  await using dom = await reactDom();
  const { AlertDialog } = await import('@base-ui/react/alert-dialog');
  const { ClockProvider, Confirm } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  const changes: boolean[] = [];
  let clicks = 0;
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(
          Confirm,
          {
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
              createElement(
                Confirm.Action,
                {
                  id: 'action',
                  onClick: () => {
                    clicks += 1;
                  },
                },
                'Delete',
              ),
            ),
          ),
        ),
      }),
    );
  });

  // Act
  await act(async () =>
    document.querySelector<HTMLButtonElement>('#action')?.click(),
  );
  for (let frame = 0; frame < 3; frame++) await act(nextFrame);

  // Assert
  assert.equal(clicks, 1);
  assert.deepEqual(changes, []);
  assert.ok(document.querySelector('[role="alertdialog"][data-open]'));
});
