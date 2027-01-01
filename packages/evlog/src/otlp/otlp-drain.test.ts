import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { describe, test } from 'node:test';

import {
  defineEvlog,
  initLogger,
  log,
  toLoggerConfig,
  toMiddlewareOptions,
} from 'evlog';
import { type EvlogVariables, evlog } from 'evlog/hono';
import { Hono } from 'hono';

import { LogsDroppedWarning, RemoteSink, serverPreset } from '../index.ts';
import { createOTLPDrain } from './index.ts';

// A collector that keeps what it gets, and answers each request with status.
async function collector(status: number) {
  const received: unknown[] = [];
  const server = createServer((request, response) => {
    void text(request).then((body) => {
      received.push(JSON.parse(body));
      response.writeHead(status).end();
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new TypeError('The collector listens on no port');
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    received,
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  };
}

describe('createOTLPDrain', () => {
  test('a record has the message of its event as its text, else the name of the event, and a request keeps its summary, all under the name of the service', async () => {
    await using store = await collector(200);
    const sink = new RemoteSink(
      'otlp',
      createOTLPDrain({
        endpoint: store.endpoint,
        serviceName: 'api',
        recordShape: 'compact',
        semanticConventions: true,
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
      app.get('/orders', (c) => c.text('ok'));

      log.info({ event: 'pass.finish', message: 'The pass succeeded' });
      log.error({ event: 'writer.stopped', error: new Error('no rows') });
      log.info({ port: 3100 });
      await app.request('/orders');
      await sink.flush();

      const service = {
        attributes: [{ key: 'service.name', value: { stringValue: 'api' } }],
      };
      const record = (stringValue: string) => ({
        resource: service,
        scopeLogs: [{ logRecords: [{ body: { stringValue } }] }],
      });
      assert.partialDeepStrictEqual(store.received, [
        {
          resourceLogs: [
            record('The pass succeeded'),
            record('writer.stopped'),
            record('api'),
          ],
        },
      ]);
      assert.match(JSON.stringify(store.received), /"GET \/orders \(200\)"/);
    } finally {
      initLogger();
    }
  });

  test('a batch that the collector refuses is a LogsDroppedWarning', async () => {
    await using store = await collector(400);
    const dropped = Promise.withResolvers<LogsDroppedWarning>();
    const listen = (warning: Error) => {
      if (warning instanceof LogsDroppedWarning && warning.sink === 'refused')
        dropped.resolve(warning);
    };
    process.on('warning', listen);
    try {
      const sink = new RemoteSink(
        'refused',
        createOTLPDrain({
          endpoint: store.endpoint,
          serviceName: 'api',
          recordShape: 'compact',
          semanticConventions: true,
        }),
      );
      void sink.plugin().drain?.({
        event: {
          timestamp: '2027-01-01T00:00:00.000Z',
          level: 'info',
          service: 'api',
          environment: 'test',
          event: 'server.started',
        },
      });
      await sink.flush();

      assert.equal((await dropped.promise).count, 1);
    } finally {
      process.off('warning', listen);
    }
  });
});
