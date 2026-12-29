import assert from 'node:assert/strict';
import { describe } from 'node:test';

import {
  type ClientLogContext,
  type WideEvent,
  defineEvlog,
  definePlugin,
  drainPlugin,
  getEnvironment,
  initLogger,
  toLoggerConfig,
} from 'evlog';
import { Hono } from 'hono';

import type { Clock } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';

import { serverPreset } from '../index.ts';
import { clientLogs } from './index.ts';

// clientLogs() reads only performance.now() of its clock; a timer would be a
// bug, so the timer members fail the test.
function manualClock(): Clock & { now: number } {
  const clock: Clock & { now: number } = {
    now: 0,
    setTimeout: (): never => assert.fail('clientLogs set a timer'),
    clearTimeout: (): never => assert.fail('clientLogs cleared a timer'),
    performance: { now: () => clock.now },
  };
  return clock;
}

// Each test gets its own config, so the events reach only its own capture
// plugins.
function serve(clock: Clock, events = 3) {
  const drained: WideEvent[] = [];
  const clientLogged: ClientLogContext[] = [];
  const config = defineEvlog({
    extends: serverPreset(),
    service: 'api',
    silent: true,
    plugins: [
      drainPlugin('capture', ({ event }) => {
        drained.push(event);
      }),
      definePlugin({
        name: 'client-log-capture',
        onClientLog: (context) => {
          clientLogged.push(context);
        },
      }),
    ],
  });
  const app = new Hono();
  app.route(
    '/api/client-logs',
    clientLogs({ config, budget: { events, windowMs: 60_000 }, clock }),
  );
  return {
    app,
    config,
    clientEvent: (fields: Record<string, unknown> = {}) => ({
      event: {
        timestamp: '2026-12-17T09:30:00.000Z',
        level: 'warn',
        service: 'client',
        message: 'checkout button did not render',
        ...fields,
      },
    }),
    clientEvents: () => drained,
    clientLogged: () => clientLogged,
  };
}

function send(
  app: Hono,
  batch: unknown,
  fetchMetadata: Record<string, string> = { 'sec-fetch-site': 'same-origin' },
): Promise<Response> {
  return Promise.resolve(
    app.request('/api/client-logs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...fetchMetadata,
      },
      body: JSON.stringify(batch),
    }),
  );
}

describe('clientLogs', () => {
  test('a batch from the same origin is 204 and each event is emitted with source client', async () => {
    const { app, clientEvent, clientEvents, clientLogged } =
      serve(manualClock());

    const response = await send(app, [
      clientEvent(),
      clientEvent({ level: 'error', message: 'chunk failed to load' }),
    ]);

    assert.equal(response.status, 204);
    assert.partialDeepStrictEqual(clientEvents(), [
      {
        source: 'client',
        level: 'warn',
        service: getEnvironment().service,
        timestamp: '2026-12-17T09:30:00.000Z',
        message: 'checkout button did not render',
      },
      { source: 'client', level: 'error', message: 'chunk failed to load' },
    ]);
    assert.partialDeepStrictEqual(clientLogged(), [
      {
        payload: { message: 'checkout button did not render' },
        request: { method: 'POST', path: '/api/client-logs' },
      },
      { payload: { message: 'chunk failed to load' } },
    ]);
  });

  test("a client event's secret is redacted", async () => {
    const { app, clientEvent, clientEvents } = serve(manualClock());

    await send(app, [clientEvent({ authorization: 'Bearer abc.def.ghi' })]);

    assert.partialDeepStrictEqual(clientEvents(), [
      { authorization: '[REDACTED]' },
    ]);
  });

  // The only test here that sets evlog's config, which is one for the whole
  // process while the tests of this file run at the same time: a second one
  // would replace the sampling. env keeps the service that the others read.
  test('under a process config of 0 % info sampling, a forged audit record or keep flag stores no info event, and a secret in a stored duration is masked', async () => {
    try {
      const { app, config, clientEvent, clientEvents } = serve(manualClock());
      initLogger({
        ...toLoggerConfig(config),
        env: getEnvironment(),
        sampling: { rates: { info: 0 } },
      });

      const response = await send(app, [
        clientEvent({
          level: 'info',
          message: 'forged audit',
          audit: {
            action: 'user.delete',
            actor: { type: 'user', id: 'admin' },
            outcome: 'success',
          },
        }),
        clientEvent({
          level: 'info',
          message: 'forced keep',
          _auditForceKeep: true,
        }),
        clientEvent({
          message: 'sampled in',
          duration: 'Bearer abc.def.ghijklmnop',
        }),
      ]);

      assert.equal(response.status, 204);
      assert.deepEqual(
        clientEvents().map(({ message }) => message),
        ['sampled in'],
      );
      assert.match(String(clientEvents()[0]?.duration), /^Bearer (?!abc)/);
    } finally {
      initLogger();
    }
  });

  test('an audit record and the internal keys of evlog are not on the stored event', async () => {
    const { app, clientEvent, clientEvents } = serve(manualClock());

    await send(app, [
      clientEvent({
        audit: {
          action: 'user.delete',
          actor: { type: 'user', id: 'admin' },
          outcome: 'success',
        },
        _parentRequestId: 'req-1',
        component: 'checkout',
      }),
    ]);

    assert.partialDeepStrictEqual(clientEvents(), [{ component: 'checkout' }]);
    assert.deepEqual(
      Object.keys(clientEvents()[0] ?? {}).filter(
        (key) => key === 'audit' || key.startsWith('_'),
      ),
      [],
    );
  });

  void test.each(
    [
      { sent: { durationMs: 1234, duration: '1.23s' } },
      { sent: { durationMs: 1234 } },
      { sent: { duration: '1.23s' } },
      { sent: {} },
    ],
    ({ sent }) =>
      test(`an event sent with the durations ${JSON.stringify(sent)} is stored with only those`, async () => {
        const { app, clientEvent, clientEvents } = serve(manualClock());

        await send(app, [clientEvent(sent)]);

        assert.equal(clientEvents().length, 1);
        assert.deepEqual(
          Object.fromEntries(
            Object.entries(clientEvents()[0] ?? {}).filter(([key]) =>
              key.startsWith('duration'),
            ),
          ),
          sent,
        );
      }),
  );

  test('a cross-site request is refused with 403 and emits nothing', async () => {
    const { app, clientEvent, clientEvents } = serve(manualClock());

    const response = await send(app, [clientEvent()], {
      'sec-fetch-site': 'cross-site',
    });

    assert.equal(response.status, 403);
    assert.deepEqual(clientEvents(), []);
  });

  test('a request with no sec-fetch-site is refused with 403', async () => {
    const { app, clientEvent } = serve(manualClock());

    const response = await send(app, [clientEvent()], {});

    assert.equal(response.status, 403);
  });

  test('a batch with a level evlog lacks is refused with 400 and emits none of its events', async () => {
    const { app, clientEvent, clientEvents } = serve(manualClock());

    const response = await send(app, [
      clientEvent(),
      clientEvent({ level: 'verbose' }),
    ]);

    assert.equal(response.status, 400);
    assert.deepEqual(clientEvents(), []);
  });

  test('an event with no timestamp is refused with 400', async () => {
    const { app, clientEvent, clientEvents } = serve(manualClock());

    const response = await send(app, [clientEvent({ timestamp: undefined })]);

    assert.equal(response.status, 400);
    assert.deepEqual(clientEvents(), []);
  });

  test('a timestamp that is not ISO 8601 is refused with 400', async () => {
    const { app, clientEvent } = serve(manualClock());

    const response = await send(app, [
      clientEvent({ timestamp: 'Thu Dec 17 2026 09:30:00 GMT' }),
    ]);

    assert.equal(response.status, 400);
  });

  test('an ISO 8601 timestamp of a day that does not exist is refused with 400', async () => {
    const { app, clientEvent } = serve(manualClock());

    const response = await send(app, [
      clientEvent({ timestamp: '2026-13-45T09:30:00.000Z' }),
    ]);

    assert.equal(response.status, 400);
  });

  test('one event that is not in a batch is refused with 400', async () => {
    const { app, clientEvent } = serve(manualClock());

    const response = await send(app, clientEvent());

    assert.equal(response.status, 400);
  });

  test('a body that is not JSON is refused with 400', async () => {
    const { app } = serve(manualClock());

    const response = await Promise.resolve(
      app.request('/api/client-logs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
        },
        body: '[{"event":',
      }),
    );

    assert.equal(response.status, 400);
  });

  test('a batch past the budget of the window is refused with 429 and emits nothing', async () => {
    const { app, clientEvent, clientEvents } = serve(manualClock(), 3);
    await send(app, [clientEvent(), clientEvent()]);

    const response = await send(app, [clientEvent(), clientEvent()]);

    assert.equal(response.status, 429);
    assert.equal(clientEvents().length, 2);
  });

  test('the budget is whole again once the window has passed', async () => {
    const clock = manualClock();
    const { app, clientEvent, clientEvents } = serve(clock, 3);
    await send(app, [clientEvent(), clientEvent(), clientEvent()]);
    clock.now = 59_999;
    const late = await send(app, [clientEvent()]);

    clock.now = 60_000;
    const response = await send(app, [clientEvent(), clientEvent()]);

    assert.deepEqual([late.status, response.status], [429, 204]);
    assert.equal(clientEvents().length, 5);
  });
});
