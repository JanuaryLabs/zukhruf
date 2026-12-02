import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { buttonName, statusNames } from '../testing/dom.ts';
import { reactDom } from '../testing/react-dom.ts';

test('a loading button given a spinner draws that spinner in place of the default one, and its label does not join the name of the button', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  await act(async () => {
    root.render(
      createElement(ClockProvider, {
        clock,
        children: createElement(
          TheButton,
          {
            loading: true,
            spinner: createElement('span', {
              role: 'status',
              'aria-label': 'Saving',
            }),
          },
          'Save',
        ),
      }),
    );
  });

  // Act
  await act(() => clock.tickAsync(300));

  // Assert
  assert.ok(document.querySelector('button [aria-label="Saving"]'));
  assert.equal(document.querySelector('[data-slot="spinner"]'), null);
  assert.deepEqual(
    { name: buttonName(), statuses: statusNames() },
    { name: 'Save', statuses: [] },
  );
});
