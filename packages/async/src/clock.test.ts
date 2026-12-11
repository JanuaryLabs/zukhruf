import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';

import { type Clock, isAttachable } from './clock.ts';

describe('isAttachable', () => {
  test('a clock that has attach is attachable', () => {
    // Arrange
    const clock: Clock = Object.assign(createClock(), {
      attach: async () => ({ [Symbol.asyncDispose]: async () => {} }),
    });

    // Act
    const attachable = isAttachable(clock);

    // Assert
    assert.equal(attachable, true);
  });

  test('a clock without attach is not attachable', () => {
    // Arrange
    const clock: Clock = createClock();

    // Act
    const attachable = isAttachable(clock);

    // Assert
    assert.equal(attachable, false);
  });

  test('a clock whose attach is no function is not attachable', () => {
    // Arrange
    const clock: Clock = Object.assign(createClock(), { attach: 'idle' });

    // Act
    const attachable = isAttachable(clock);

    // Assert
    assert.equal(attachable, false);
  });
});
