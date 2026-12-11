import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HttpResponse, http } from 'msw';

import { Msw } from '../msw/msw.ts';
import { IdleClock } from './index.ts';

// Msw patches the sockets of the whole process while an interception is
// open, which breaks HTTP/2 (mswjs/interceptors#853): this test has its own
// process, apart from the h2c test of idle-clock.test.ts.

test('a request that a timer callback sends belongs to the test that armed the timer: the Msw interception that the test opened after the clock answers it', async (t) => {
  // Arrange
  // An interception of the context from before the clock, with no handler:
  // a callback that ran in the context of the clock's creation would get only
  // this one, and its request would reject.
  await using _before = new Msw().intercept();
  await using clock = new IdleClock(t, 0);
  await using _interception = new Msw().intercept(
    http.get('https://api.example.invalid/feed.xml', () =>
      HttpResponse.text('feed'),
    ),
  );
  const body = Promise.withResolvers<string>();

  // Act
  clock.setTimeout(() => {
    fetch('https://api.example.invalid/feed.xml')
      .then((response) => response.text())
      .then(body.resolve, body.reject);
  }, 1_000);

  // Assert
  assert.equal(await body.promise, 'feed');
});
