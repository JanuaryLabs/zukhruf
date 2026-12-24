import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HttpResponse, http } from 'msw';

import { Latch } from '@zukhruf/async';

import { Msw } from '../msw/msw.ts';
import { TestClock } from './index.ts';

// Msw patches the sockets of the whole process while an interception is
// open (mswjs/interceptors#853): this test has its own process.

test('a request that a timer callback sends belongs to the context that armed the timer, not to the one that steps the clock: the Msw interception of the arming context answers it', async (t) => {
  // Arrange
  // An interception of the test's own context, with no handler: a callback
  // that ran in the context of the step would get only this one, and its
  // request would reject.
  await using _before = new Msw().intercept();
  await using clock = new TestClock(t, 0);
  const body = Promise.withResolvers<string>();
  const armed = new Latch();
  const arming = (async () => {
    // After an await, the interception below belongs to this context only.
    await Promise.resolve();
    await using _interception = new Msw().intercept(
      http.get('https://api.example.invalid/feed.xml', () =>
        HttpResponse.text('feed'),
      ),
    );
    clock.setTimeout(() => {
      fetch('https://api.example.invalid/feed.xml')
        .then((response) => response.text())
        .then(body.resolve, body.reject);
    }, 1_000);
    armed.open();
    await Promise.allSettled([body.promise]);
  })();
  await armed.wait();

  // Act
  await clock.tick(1_000);

  // Assert
  try {
    assert.equal(await body.promise, 'feed');
  } finally {
    await arming;
  }
});
