import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('the action keeps the focus while the root loads, ignores a click, and shows its spinner after the delay', async () => {
  // Arrange
  await using dom = await reactDom();
  const { AlertDialog } = await import('@base-ui/react/alert-dialog');
  const { ClockProvider, Confirm } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  let clicks = 0;
  const render = (loading: boolean) =>
    act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(
            Confirm,
            { open: true, loading },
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
  await render(false);
  const action = document.querySelector<HTMLButtonElement>('#action');
  assert.ok(action);
  await act(async () => action.focus());
  const spinnerShows = () => action.querySelector('svg.animate-spin') !== null;

  // Act
  await render(true);
  await act(async () => action.click());
  const atStart = spinnerShows();
  await act(() => clock.tickAsync(299));
  const beforeDelay = spinnerShows();
  await act(() => clock.tickAsync(1));
  const afterDelay = spinnerShows();

  // Assert
  assert.deepEqual(
    { atStart, beforeDelay, afterDelay, clicks },
    { atStart: false, beforeDelay: false, afterDelay: true, clicks: 0 },
  );
  // Happy DOM leaves the focus on an element that becomes disabled, and a
  // browser moves it to the body, so the button must not match :disabled.
  assert.equal(document.activeElement, action);
  assert.equal(action.matches(':disabled'), false);
});
