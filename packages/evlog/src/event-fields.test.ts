import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type WideEvent,
  defineEvlog,
  drainPlugin,
  initLogger,
  toLoggerConfig,
  toMiddlewareOptions,
} from 'evlog';
import { type EvlogVariables, evlog } from 'evlog/hono';
import { Hono } from 'hono';

import { eventFields, serverPreset } from './index.ts';

describe('eventFields', () => {
  test("the fields are on a request's wide event", async () => {
    try {
      const events: WideEvent[] = [];
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [
          eventFields({ component: 'billing', team: 'payments' }),
          drainPlugin('capture', ({ event }) => {
            events.push(event);
          }),
        ],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(evlog(toMiddlewareOptions(config)));
      app.get('/invoices', (c) => c.text('ok'));

      await app.request('/invoices');

      assert.partialDeepStrictEqual(events, [
        { path: '/invoices', component: 'billing', team: 'payments' },
      ]);
    } finally {
      initLogger();
    }
  });
});
