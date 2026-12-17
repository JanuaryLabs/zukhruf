import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { INVALID_SPAN_CONTEXT, context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { TracerProvider } from '@opentelemetry/sdk-trace';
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

import { serverPreset } from '../index.ts';
import { traceContext } from './index.ts';

const incomingTraceparent =
  '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

describe('traceContext', () => {
  test("a request inside an active span has the span's trace and span ids", async () => {
    const provider = new TracerProvider();
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    try {
      const events: WideEvent[] = [];
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [
          traceContext(),
          drainPlugin('capture', ({ event }) => {
            events.push(event);
          }),
        ],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(evlog(toMiddlewareOptions(config)));
      app.get('/', (c) => c.text('ok'));

      const server = await provider
        .getTracer('test')
        .startActiveSpan('GET /', async (span) => {
          await app.request('/');
          span.end();
          return span.spanContext();
        });

      assert.partialDeepStrictEqual(events, [
        { traceId: server.traceId, spanId: server.spanId },
      ]);
    } finally {
      context.disable();
      initLogger();
      await provider.shutdown();
    }
  });

  test("registered after serverPreset()'s plugins, the active span's trace id overwrites the incoming traceparent's", async () => {
    const provider = new TracerProvider();
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    try {
      const events: WideEvent[] = [];
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [
          traceContext(),
          drainPlugin('capture', ({ event }) => {
            events.push(event);
          }),
        ],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(evlog(toMiddlewareOptions(config)));
      app.get('/', (c) => c.text('ok'));

      const server = await provider
        .getTracer('test')
        .startActiveSpan('GET /', async (span) => {
          await app.request('/', {
            headers: { traceparent: incomingTraceparent },
          });
          span.end();
          return span.spanContext();
        });

      assert.partialDeepStrictEqual(events, [
        { traceId: server.traceId, spanId: server.spanId },
      ]);
    } finally {
      context.disable();
      initLogger();
      await provider.shutdown();
    }
  });

  test('a span context that is not valid leaves the ids of the incoming traceparent', async () => {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    try {
      const events: WideEvent[] = [];
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [
          traceContext(),
          drainPlugin('capture', ({ event }) => {
            events.push(event);
          }),
        ],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(evlog(toMiddlewareOptions(config)));
      app.get('/', (c) => c.text('ok'));
      const active = trace.setSpan(
        context.active(),
        trace.wrapSpanContext(INVALID_SPAN_CONTEXT),
      );

      await context.with(active, () =>
        app.request('/', { headers: { traceparent: incomingTraceparent } }),
      );

      assert.equal(events.length, 1);
      const [event] = events;
      assert.deepEqual(
        { traceId: event?.traceId, spanId: event?.spanId },
        { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: undefined },
      );
    } finally {
      context.disable();
      initLogger();
    }
  });
});
