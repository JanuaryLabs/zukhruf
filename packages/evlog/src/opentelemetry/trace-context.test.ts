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

import { requestLogging } from '../hono/index.ts';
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

  test("a text/event-stream answer whose body ends after the request's span has that span's trace and span ids", async () => {
    const provider = new TracerProvider();
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    try {
      const emitted = Promise.withResolvers<WideEvent>();
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [
          traceContext(),
          drainPlugin('capture', ({ event }) => {
            emitted.resolve(event);
          }),
        ],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono();
      app.use(requestLogging(config));
      const body = new TransformStream<Uint8Array, Uint8Array>();
      app.get('/', (c) =>
        c.body(body.readable, 200, { 'content-type': 'text/event-stream' }),
      );
      const tracer = provider.getTracer('test');

      const { response, server } = await tracer.startActiveSpan(
        'GET /',
        async (span) => {
          const answer = await app.request('/');
          span.end();
          return { response: answer, server: span.spanContext() };
        },
      );
      // Buffered before it is read, the body ends in the reader's context.
      await new Response('data: ok\n\n').body?.pipeTo(body.writable);
      const text = await response.text();
      const event = await emitted.promise;

      assert.equal(text, 'data: ok\n\n');
      assert.deepEqual(
        { traceId: event.traceId, spanId: event.spanId },
        { traceId: server.traceId, spanId: server.spanId },
      );
    } finally {
      context.disable();
      initLogger();
      await provider.shutdown();
    }
  });

  test("a text/event-stream answer to a request with a traceparent has the ids of the server's span, not the header's", async () => {
    const provider = new TracerProvider();
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    try {
      const emitted = Promise.withResolvers<WideEvent>();
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [
          traceContext(),
          drainPlugin('capture', ({ event }) => {
            emitted.resolve(event);
          }),
        ],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono();
      app.use(requestLogging(config));
      const body = new TransformStream<Uint8Array, Uint8Array>();
      app.get('/', (c) =>
        c.body(body.readable, 200, { 'content-type': 'text/event-stream' }),
      );
      const tracer = provider.getTracer('test');

      const { response, server } = await tracer.startActiveSpan(
        'GET /',
        async (span) => {
          const answer = await app.request('/', {
            headers: { traceparent: incomingTraceparent },
          });
          span.end();
          return { response: answer, server: span.spanContext() };
        },
      );
      // Buffered before it is read, the body ends in the reader's context.
      await new Response('data: ok\n\n').body?.pipeTo(body.writable);
      const text = await response.text();
      const event = await emitted.promise;

      assert.equal(text, 'data: ok\n\n');
      assert.deepEqual(
        { traceId: event.traceId, spanId: event.spanId },
        { traceId: server.traceId, spanId: server.spanId },
      );
    } finally {
      context.disable();
      initLogger();
      await provider.shutdown();
    }
  });

  test("a text/event-stream answer whose body is read inside another span has the ids of the request's span", async () => {
    const provider = new TracerProvider();
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    try {
      const emitted = Promise.withResolvers<WideEvent>();
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [
          traceContext(),
          drainPlugin('capture', ({ event }) => {
            emitted.resolve(event);
          }),
        ],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono();
      app.use(requestLogging(config));
      const body = new TransformStream<Uint8Array, Uint8Array>();
      app.get('/', (c) =>
        c.body(body.readable, 200, { 'content-type': 'text/event-stream' }),
      );
      const tracer = provider.getTracer('test');

      const { response, server } = await tracer.startActiveSpan(
        'GET /',
        async (span) => {
          const answer = await app.request('/');
          span.end();
          return { response: answer, server: span.spanContext() };
        },
      );
      // Buffered before it is read, the body ends in the reader's context.
      await new Response('data: ok\n\n').body?.pipeTo(body.writable);
      const text = await tracer.startActiveSpan('read', async (span) => {
        const read = await response.text();
        span.end();
        return read;
      });
      const event = await emitted.promise;

      assert.equal(text, 'data: ok\n\n');
      assert.deepEqual(
        { traceId: event.traceId, spanId: event.spanId },
        { traceId: server.traceId, spanId: server.spanId },
      );
    } finally {
      context.disable();
      initLogger();
      await provider.shutdown();
    }
  });
});
