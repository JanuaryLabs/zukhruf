import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, test } from 'node:test';

import {
  type WideEvent,
  defineEvlog,
  initLogger,
  log,
  toLoggerConfig,
} from 'evlog';
import { DrainDeliveryError } from 'evlog/toolkit';

import { RemoteSink, serverPreset, withWideEvent } from '../index.ts';
import { createSentryIssuesDrain } from './index.ts';

interface Envelope {
  url: URL;
  lines: unknown[];
}

// An in-process Sentry envelope endpoint: it keeps each request and answers
// with the status and headers that `answer` gives for that request's index.
async function sentry(
  answer: (index: number) => {
    status: number;
    headers?: Record<string, string>;
  },
) {
  const envelopes: Envelope[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { status, headers } = answer(envelopes.length);
      envelopes.push({
        url: new URL(String(request.url), 'http://127.0.0.1'),
        lines: Buffer.concat(chunks)
          .toString()
          .split('\n')
          .filter((line) => line !== '')
          .map((line): unknown => JSON.parse(line)),
      });
      response.writeHead(status, headers).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);
  return {
    dsn: `http://publickey@127.0.0.1:${address.port}/42`,
    envelopes,
    [Symbol.asyncDispose]: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

const accepted = () => ({ status: 200 });

// The type of each item of an envelope; its first and last lines are the
// envelope header and the payload.
function itemTypes(envelope: Envelope): unknown[] {
  return envelope.lines
    .slice(1, -1)
    .map((line) =>
      typeof line === 'object' && line !== null && 'type' in line
        ? line.type
        : line,
    );
}

// evlog keeps one config for the whole process (initLogger), so each test
// starts a fresh config with its own sink and resets the process config in
// its finally.
function logTo(sink: RemoteSink) {
  initLogger(
    toLoggerConfig(
      defineEvlog({
        extends: serverPreset(),
        service: 'worker',
        silent: true,
        env: { environment: 'production', version: '1.4.0' },
        plugins: [sink.plugin()],
      }),
    ),
  );
}

function errorEvent(fields: Partial<WideEvent>): WideEvent {
  return {
    timestamp: '2026-12-21T09:59:59.000Z',
    level: 'error',
    service: 'worker',
    environment: 'production',
    error: { name: 'Error', message: 'boom' },
    ...fields,
  };
}

describe('createSentryIssuesDrain', () => {
  test('a failed withWideEvent work is one envelope with one event item and no log item', async () => {
    await using server = await sentry(accepted);
    const sink = new RemoteSink(
      'sentry-issues',
      createSentryIssuesDrain({ dsn: server.dsn }),
    );
    try {
      logTo(sink);

      await assert.rejects(
        withWideEvent('nightly.import', async () => {
          throw new Error('the import failed');
        }),
        { message: 'the import failed' },
      );
      await sink.flush();

      assert.deepEqual(server.envelopes.map(itemTypes), [['event']]);
      assert.partialDeepStrictEqual(server.envelopes[0]?.lines, [
        { sdk: { name: 'evlog' } },
        { type: 'event' },
        {
          level: 'error',
          transaction: 'INTERNAL nightly.import',
          exception: {
            values: [{ type: 'Error', value: 'the import failed' }],
          },
        },
      ]);
    } finally {
      initLogger();
    }
  });

  test('a bare log.error is one envelope with one event item', async () => {
    await using server = await sentry(accepted);
    const sink = new RemoteSink(
      'sentry-issues',
      createSentryIssuesDrain({ dsn: server.dsn }),
    );
    try {
      logTo(sink);

      log.error({ action: 'cache.refresh', error: new Error('stale cache') });
      await sink.flush();

      assert.deepEqual(server.envelopes.map(itemTypes), [['event']]);
      assert.partialDeepStrictEqual(server.envelopes[0]?.lines[2], {
        exception: { values: [{ value: 'stale cache' }] },
      });
    } finally {
      initLogger();
    }
  });

  test('an info event sends no request', async () => {
    await using server = await sentry(accepted);
    const sink = new RemoteSink(
      'sentry-issues',
      createSentryIssuesDrain({ dsn: server.dsn }),
    );
    try {
      logTo(sink);

      await withWideEvent('nightly.import', async (log) => {
        log.set({ rows: 12 });
      });
      log.info('cache', 'refreshed');
      await sink.flush();

      assert.equal(server.envelopes.length, 0);
    } finally {
      initLogger();
    }
  });

  test('an error with a 4xx status sends no request', async () => {
    await using server = await sentry(accepted);
    const sink = new RemoteSink(
      'sentry-issues',
      createSentryIssuesDrain({ dsn: server.dsn }),
    );
    try {
      logTo(sink);

      await assert.rejects(
        withWideEvent('order.lookup', async () => {
          throw Object.assign(new Error('no such order'), { status: 404 });
        }),
        { status: 404 },
      );
      await sink.flush();

      assert.equal(server.envelopes.length, 0);
    } finally {
      initLogger();
    }
  });

  test('the environment and the release of the issue are those of the event', async () => {
    await using server = await sentry(accepted);
    const drain = createSentryIssuesDrain({ dsn: server.dsn });

    await drain.raw({
      event: errorEvent({ environment: 'staging', version: '2.0.0' }),
    });

    assert.partialDeepStrictEqual(server.envelopes[0]?.lines[2], {
      environment: 'staging',
      release: '2.0.0',
    });
  });

  test("the request authenticates with the DSN's public key", async () => {
    await using server = await sentry(accepted);
    const drain = createSentryIssuesDrain({ dsn: server.dsn });

    await drain.raw({ event: errorEvent({}) });

    const [envelope] = server.envelopes;
    assert.ok(envelope);
    assert.equal(envelope.url.pathname, '/api/42/envelope/');
    assert.equal(envelope.url.searchParams.get('sentry_key'), 'publickey');
  });

  test('a 429 with Retry-After loses its event, and no event is sent while the limit lasts', async () => {
    await using server = await sentry(() => ({
      status: 429,
      headers: { 'Retry-After': '120' },
    }));
    const drain = createSentryIssuesDrain({ dsn: server.dsn });

    await assert.rejects(
      drain.raw([{ event: errorEvent({}) }, { event: errorEvent({}) }]),
      (error) =>
        error instanceof DrainDeliveryError &&
        !error.retryable &&
        error.rejected === 2,
    );
    await assert.rejects(
      drain.raw({ event: errorEvent({}) }),
      (error) => error instanceof DrainDeliveryError && error.rejected === 1,
    );

    assert.equal(server.envelopes.length, 1);
  });

  test('an answer whose X-Sentry-Rate-Limits names error events stops the next ones until it ends', async () => {
    await using server = await sentry(() => ({
      status: 200,
      headers: { 'X-Sentry-Rate-Limits': '60:error:organization' },
    }));
    const drain = createSentryIssuesDrain({ dsn: server.dsn });

    await assert.rejects(
      drain.raw([{ event: errorEvent({}) }, { event: errorEvent({}) }]),
      (error) =>
        error instanceof DrainDeliveryError &&
        !error.retryable &&
        error.rejected === 1,
    );

    assert.equal(server.envelopes.length, 1);
  });

  test('a rate limit of another category does not stop error events', async () => {
    await using server = await sentry(() => ({
      status: 200,
      headers: { 'X-Sentry-Rate-Limits': '60:transaction:organization' },
    }));
    const drain = createSentryIssuesDrain({ dsn: server.dsn });

    await drain.raw([{ event: errorEvent({}) }, { event: errorEvent({}) }]);

    assert.equal(server.envelopes.length, 2);
  });

  test('an event Sentry refuses is counted as rejected, and the rest of the batch is sent', async () => {
    await using server = await sentry((index) =>
      index === 0 ? { status: 400 } : { status: 200 },
    );
    const drain = createSentryIssuesDrain({ dsn: server.dsn });

    await assert.rejects(
      drain.raw([{ event: errorEvent({}) }, { event: errorEvent({}) }]),
      (error) =>
        error instanceof DrainDeliveryError &&
        !error.retryable &&
        error.rejected === 1,
    );
    assert.equal(server.envelopes.length, 2);
  });

  test('a string that is not a DSN throws when the drain is made', () => {
    assert.throws(() => createSentryIssuesDrain({ dsn: 'not a dsn' }), {
      name: 'TypeError',
      message: 'Invalid Sentry DSN',
    });
  });
});
