import assert from 'node:assert/strict';
import { test } from 'node:test';

import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { type WideEvent, defineEvlog, drainPlugin } from 'evlog';
import { Hono } from 'hono';
import { contextStorage } from 'hono/context-storage';

import { requestLogging } from '../hono/index.ts';
import { serverPreset } from '../index.ts';
import { logSpanAttributes } from './index.ts';

test('the log events of two requests at once each get the named attributes of their own spans, and no other attribute', async () => {
  const tracing = new TracerProvider({
    spanProcessors: [logSpanAttributes(['gen_ai.conversation.id'])],
  });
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
        drainPlugin('capture', ({ event }) => {
          events.push(event);
        }),
      ],
    });
    const tracer = tracing.getTracer('test');
    const bothInside = Promise.withResolvers<undefined>();
    let inside = 0;
    const app = new Hono()
      .use(contextStorage(), requestLogging(config))
      .get('/calls/:id', async (c) => {
        c.get('log').set({ call: c.req.param('id') });
        if (++inside === 2) bothInside.resolve(undefined);
        await bothInside.promise;
        tracer
          .startSpan('tools/call', {
            attributes: {
              'gen_ai.conversation.id': c.req.param('id'),
              'gen_ai.tool.call.arguments': 'what was asked',
            },
          })
          .end();
        return c.text('ok');
      });
    tracer
      .startSpan('job', { attributes: { 'gen_ai.conversation.id': 'none' } })
      .end();

    await Promise.all([app.request('/calls/a'), app.request('/calls/b')]);

    assert.deepEqual(
      Object.fromEntries(
        events.map((event) => [event.call, event['gen_ai.conversation.id']]),
      ),
      { a: 'a', b: 'b' },
    );
    assert.doesNotMatch(JSON.stringify(events), /what was asked/);
  } finally {
    context.disable();
    await tracing.shutdown();
  }
});
