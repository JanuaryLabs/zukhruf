import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';
import { act, createElement } from 'react';

import { reactDom } from '../testing/react-dom.ts';

test('a loading button is disabled for assistive technology without the disabled attribute, and the same button is enabled when it stops loading', async () => {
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
          children: createElement(TheButton, { loading }, 'Save'),
        }),
      );
    });
  const state = () => {
    const button = document.querySelector('button');
    return {
      ariaDisabled: button?.getAttribute('aria-disabled') === 'true',
      disabled: button?.hasAttribute('disabled'),
    };
  };

  // Act
  await render(true);
  const whileLoading = state();
  await render(false);
  const afterLoading = state();

  // Assert
  assert.deepEqual(whileLoading, { ariaDisabled: true, disabled: false });
  assert.deepEqual(afterLoading, { ariaDisabled: false, disabled: false });
});
