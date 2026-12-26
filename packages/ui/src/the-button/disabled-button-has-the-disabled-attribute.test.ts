import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a button that the caller disables has the disabled attribute, also while loading', async () => {
  // Arrange
  await using dom = await reactDom();
  const { ClockProvider, TheButton } = await import('@zukhruf/ui');
  const clock = createClock();
  await using root = dom.createRoot();
  const render = (loading: boolean) =>
    act(async () => {
      root.render(
        createElement(ClockProvider, {
          clock,
          children: createElement(
            TheButton,
            { disabled: true, loading },
            'Save',
          ),
        }),
      );
    });

  // Act
  await render(false);
  const idle = document.querySelector('button')?.hasAttribute('disabled');
  await render(true);
  const loading = document.querySelector('button')?.hasAttribute('disabled');

  // Assert
  assert.deepEqual({ idle, loading }, { idle: true, loading: true });
});
