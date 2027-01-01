import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  type WideEvent,
  defineEvlog,
  initLogger,
  log,
  toLoggerConfig,
  toMiddlewareOptions,
} from 'evlog';
import { type EvlogVariables, evlog } from 'evlog/hono';
import { Hono } from 'hono';

import { RemoteSink, serverPreset } from '../index.ts';
import { createCloudLoggingDrain } from './index.ts';

// A stream that keeps each chunk written to it.
function capture() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return {
    stream,
    chunks,
    entries: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line !== '')
        .map((line): object => {
          const entry: unknown = JSON.parse(line);
          if (typeof entry !== 'object' || entry === null)
            throw new TypeError(`An entry is no JSON object: ${line}`);
          return entry;
        }),
  };
}

function event(level: WideEvent['level']): WideEvent {
  return {
    timestamp: '2026-12-17T10:00:00.000Z',
    level,
    service: 'api',
    environment: 'production',
    method: 'GET',
    path: '/orders',
    status: 200,
  };
}

describe('createCloudLoggingDrain', () => {
  test("a request's event is one JSON line with its severity, its summary as the message, and its trace as the trace's resource name", async () => {
    const output = capture();
    const sink = new RemoteSink(
      'google-cloud',
      createCloudLoggingDrain({
        projectId: 'acme-prod',
        stream: output.stream,
      }),
    );
    try {
      const config = defineEvlog({
        extends: serverPreset(),
        service: 'api',
        silent: true,
        plugins: [sink.plugin()],
      });
      initLogger(toLoggerConfig(config));
      const app = new Hono<EvlogVariables>();
      app.use(evlog(toMiddlewareOptions(config)));
      app.get('/orders', () => {
        throw new Error('database is down');
      });

      await app.request('/orders', {
        headers: {
          traceparent:
            '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        },
      });
      await sink.flush();

      assert.equal(output.chunks.length, 1);
      assert.ok(output.chunks[0]?.endsWith('}\n'));
      const entries = output.entries();
      assert.partialDeepStrictEqual(entries, [
        {
          severity: 'ERROR',
          message: 'GET /orders (500)',
          'logging.googleapis.com/trace':
            'projects/acme-prod/traces/4bf92f3577b34da6a3ce929d0e0e4736',
          service: 'api',
          error: { message: 'database is down' },
        },
      ]);
      assert.deepEqual(
        entries.map((entry) => ({
          level: 'level' in entry,
          traceId: 'traceId' in entry,
        })),
        [{ level: false, traceId: false }],
      );
    } finally {
      initLogger();
    }
  });

  test('a batch is one line for each event, with the Cloud Logging severity of each evlog level', async () => {
    const output = capture();
    const drain = createCloudLoggingDrain({
      projectId: 'acme-prod',
      stream: output.stream,
    });

    await drain(
      (['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const).map(
        (level) => ({ event: event(level) }),
      ),
    );

    assert.partialDeepStrictEqual(output.entries(), [
      { severity: 'DEBUG' },
      { severity: 'DEBUG' },
      { severity: 'INFO' },
      { severity: 'WARNING' },
      { severity: 'ERROR' },
      { severity: 'CRITICAL' },
    ]);
    assert.equal(output.entries().length, 6);
  });

  test("one event with a span id has it as Cloud Logging's span id", async () => {
    const output = capture();
    const drain = createCloudLoggingDrain({
      projectId: 'acme-prod',
      stream: output.stream,
    });

    await drain({
      event: {
        ...event('info'),
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
      },
    });

    const entries = output.entries();
    assert.partialDeepStrictEqual(entries, [
      {
        severity: 'INFO',
        'logging.googleapis.com/trace':
          'projects/acme-prod/traces/4bf92f3577b34da6a3ce929d0e0e4736',
        'logging.googleapis.com/spanId': '00f067aa0ba902b7',
      },
    ]);
    assert.deepEqual(
      entries.map((entry) => 'spanId' in entry),
      [false],
    );
  });

  test("an event's timestamp is Cloud Logging's time of the entry", async () => {
    const output = capture();
    const drain = createCloudLoggingDrain({
      projectId: 'acme-prod',
      stream: output.stream,
    });

    await drain({ event: event('info') });

    const entries = output.entries();
    assert.partialDeepStrictEqual(entries, [
      { time: '2026-12-17T10:00:00.000Z' },
    ]);
    assert.deepEqual(
      entries.map((entry) => 'timestamp' in entry),
      [false],
    );
  });

  test("a bare log event given to the config's drain has its own text as the message, else its name", async () => {
    const output = capture();
    try {
      initLogger({
        env: { service: 'api' },
        silent: true,
        drain: createCloudLoggingDrain({
          projectId: 'acme-prod',
          stream: output.stream,
        }),
      });

      log.warn('billing', 'invoice 42 was sent twice');
      log.info({ event: 'writer.stopped' });
      await setImmediate();

      assert.partialDeepStrictEqual(output.entries(), [
        {
          severity: 'WARNING',
          message: 'invoice 42 was sent twice',
          tag: 'billing',
        },
        { severity: 'INFO', message: 'writer.stopped' },
      ]);
    } finally {
      initLogger();
    }
  });
});
