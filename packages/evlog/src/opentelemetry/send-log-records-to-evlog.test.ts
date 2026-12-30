import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SeverityNumber, context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import {
  type WideEvent,
  defineEvlog,
  drainPlugin,
  initLogger,
  toLoggerConfig,
} from 'evlog';

import { serverPreset } from '../index.ts';
import { sendLogRecordsToEvlog, traceContext } from './index.ts';

test('an error record is one evlog event at error, with the ids of its own span while another span is active', async () => {
  const tracing = new TracerProvider();
  const logging = new LoggerProvider({ processors: [sendLogRecordsToEvlog()] });
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  try {
    const events: WideEvent[] = [];
    initLogger(
      toLoggerConfig(
        defineEvlog({
          extends: serverPreset(),
          service: 'api',
          silent: true,
          plugins: [
            traceContext(),
            drainPlugin('capture', ({ event }) => {
              events.push(event);
            }),
          ],
        }),
      ),
    );
    const tracer = tracing.getTracer('test');
    const own = tracer.startSpan('copy table');
    const failure = new TypeError('the table is gone');

    tracer.startActiveSpan('another', (another) => {
      logging.getLogger('elt').emit({
        eventName: 'elt.table.failed',
        severityNumber: SeverityNumber.ERROR,
        body: 'copy failed',
        attributes: { 'elt.table': 'orders' },
        exception: failure,
        context: trace.setSpan(context.active(), own),
      });
      another.end();
    });
    own.end();

    assert.equal(events.length, 1);
    assert.doesNotMatch(JSON.stringify(events), /"exception\./);
    assert.partialDeepStrictEqual(events, [
      {
        level: 'error',
        event: 'elt.table.failed',
        message: 'copy failed',
        'elt.table': 'orders',
        error: {
          name: 'TypeError',
          message: 'the table is gone',
          stack: failure.stack,
        },
        traceId: own.spanContext().traceId,
        spanId: own.spanContext().spanId,
      },
    ]);
  } finally {
    context.disable();
    initLogger();
    await logging.shutdown();
    await tracing.shutdown();
  }
});

test('a password and an email in the body and in the message of the exception leave masked', async () => {
  const logging = new LoggerProvider({ processors: [sendLogRecordsToEvlog()] });
  try {
    const events: WideEvent[] = [];
    initLogger(
      toLoggerConfig(
        defineEvlog({
          extends: serverPreset(),
          service: 'api',
          silent: true,
          plugins: [
            drainPlugin('capture', ({ event }) => {
              events.push(event);
            }),
          ],
        }),
      ),
    );
    const secret = 'login of jane.doe@example.com with password=hunter2-body';

    logging.getLogger('elt').emit({
      severityNumber: SeverityNumber.ERROR,
      body: secret,
      exception: new Error(secret),
    });

    assert.partialDeepStrictEqual(events, [
      { event: 'elt', error: { name: 'Error' } },
    ]);
    const sent = JSON.stringify(events);
    assert.match(sent, /login of/);
    assert.doesNotMatch(sent, /jane\.doe|hunter2/);
  } finally {
    initLogger();
    await logging.shutdown();
  }
});
