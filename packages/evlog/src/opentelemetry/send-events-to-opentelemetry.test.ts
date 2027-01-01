import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { SeverityNumber, context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import {
  defineEvlog,
  initLogger,
  log,
  toLoggerConfig,
  toMiddlewareOptions,
} from 'evlog';
import { type EvlogVariables, evlog } from 'evlog/hono';
import { Hono } from 'hono';

import { serverPreset } from '../index.ts';
import { sendEventsToOpenTelemetry, traceContext } from './index.ts';

test('each event is one OpenTelemetry record, with its own text, its severity, its error as the exception with the secrets masked, and the span of its request', async () => {
  const exporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter })],
  });
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  try {
    const config = defineEvlog({
      extends: serverPreset(),
      service: 'api',
      silent: true,
      plugins: [
        traceContext(),
        sendEventsToOpenTelemetry(provider.getLogger('evlog')),
      ],
    });
    initLogger(toLoggerConfig(config));
    const app = new Hono<EvlogVariables>();
    app.use(evlog(toMiddlewareOptions(config)));
    app.get('/orders', (c) => c.text('ok'));
    const tracer = new TracerProvider().getTracer('test');

    log.info({ event: 'pass.finish', message: 'The pass ended', copies: [1] });
    log.error({
      event: 'writer.stopped',
      error: Object.assign(new TypeError('password=hunter2 is refused'), {
        code: 'ELOGIN',
      }),
    });
    const ids = await tracer.startActiveSpan('GET /orders', async (span) => {
      await app.request('/orders');
      span.end();
      return span.spanContext();
    });
    await setImmediate();

    const records = exporter.getFinishedLogRecords();
    assert.partialDeepStrictEqual(
      records.map(({ body, eventName, severityNumber, attributes }) => ({
        body,
        eventName,
        severityNumber,
        attributes,
      })),
      [
        {
          body: 'The pass ended',
          eventName: 'pass.finish',
          severityNumber: SeverityNumber.INFO,
          attributes: { copies: [1] },
        },
        {
          body: 'writer.stopped',
          eventName: 'writer.stopped',
          severityNumber: SeverityNumber.ERROR,
          attributes: {
            'exception.type': 'TypeError',
            error: { code: 'ELOGIN' },
          },
        },
        {
          body: 'GET /orders (200)',
          attributes: { path: '/orders', status: 200 },
        },
      ],
    );
    assert.doesNotMatch(
      JSON.stringify(records.map(({ attributes }) => attributes)),
      /hunter2/,
    );
    assert.partialDeepStrictEqual(records.at(-1)?.spanContext, {
      traceId: ids.traceId,
      spanId: ids.spanId,
    });
  } finally {
    context.disable();
    initLogger();
  }
});
