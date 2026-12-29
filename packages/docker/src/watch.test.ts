import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe } from 'node:test';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Docker, DockerError, type EventMessage } from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';

/**
 * A fake engine whose GET /info gives `systemTime`, and whose GET /events
 * answers with `events`. Each other request gets 404.
 */
function eventsEngine(
  directory: string,
  events: (request: IncomingMessage, response: ServerResponse) => void,
  systemTime = '2026-11-27T11:28:31.197162Z',
) {
  return fakeEngine({
    directory,
    apiVersion: '1.51',
    answer: (request, response) => {
      if (request.method === 'GET' && request.url === '/v1.51/info') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ SystemTime: systemTime }));
        return;
      }
      if (
        request.method === 'GET' &&
        request.url?.startsWith('/v1.51/events?') === true
      ) {
        events(request, response);
        return;
      }
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ message: 'page not found' }));
    },
  });
}

/** The headers of a stream of events, and no event. */
function quiet(_request: IncomingMessage, response: ServerResponse): void {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.flushHeaders();
}

/** One event as the engine writes it: a line of JSON. */
function line(event: EventMessage): string {
  return `${JSON.stringify(event)}\n`;
}

describe('docker.watch() ends the stream when the caller or the engine ends it', () => {
  test('an abort of the signal of watch() while no event comes rejects find() with the reason of the signal', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await eventsEngine(scratch.path, quiet);
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const controller = new AbortController();
    const reason = new Error('the caller stopped waiting');
    const events = await docker.watch({ signal: controller.signal });
    try {
      // Act
      const found = events.find(() => true);
      controller.abort(reason);

      // Assert
      await assert.rejects(found, (error: unknown) => error === reason);
    } finally {
      events.destroy();
    }
  });

  test('a connection that the engine closes after its answer started destroys the stream with the error of Node, not with a DockerError', async () => {
    // Arrange: the engine writes one event, then resets the connection.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await eventsEngine(
      scratch.path,
      (request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write(line({ Type: 'container', Action: 'start' }), () => {
          request.socket.destroy();
        });
      },
    );
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const events = await docker.watch();
    try {
      // Act
      const found = events.find(
        (event: EventMessage) => event.Action === 'die',
      );

      // Assert: the README gives this error for a lost connection (ADR 0011).
      await assert.rejects(found, (error: unknown) => {
        assert.ok(Error.isError(error));
        assert.equal(error instanceof DockerError, false);
        assert.equal(error.message, 'aborted');
        assert.equal(Reflect.get(error, 'code'), 'ECONNRESET');
        return true;
      });
    } finally {
      events.destroy();
    }
  });

  test('when the engine ends its answer, the stream ends and find() gives undefined', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await eventsEngine(
      scratch.path,
      (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(line({ Type: 'container', Action: 'start' }));
      },
    );
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const events = await docker.watch();
    try {
      // Act
      const found: unknown = await events.find(
        (event: EventMessage) => event.Action === 'die',
      );

      // Assert
      assert.equal(found, undefined);
      assert.equal(events.readableEnded, true);
    } finally {
      events.destroy();
    }
  });
});

describe('docker.watch() starts at an instant of the engine clock', () => {
  test('without since, GET /events carries the SystemTime of GET /info as since, with its fraction and offset, and the filters of the caller', async () => {
    // Arrange: the engine clock is years away from the clock of this process.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await eventsEngine(
      scratch.path,
      (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write(
          line({ Type: 'container', Action: 'destroy', Actor: { ID: 'c1' } }),
        );
      },
      '2020-01-01T00:00:00.5+03:00',
    );
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const filters = { container: ['c1'], event: ['destroy'] };

    // Act
    const events = await docker.watch({ filters });
    try {
      const destroyed: unknown = await events.find(
        (event: EventMessage) => event.Action === 'destroy',
      );

      // Assert
      assert.partialDeepStrictEqual(destroyed, { Actor: { ID: 'c1' } });
      assert.deepEqual(engine.paths, [
        '/_ping',
        '/v1.51/info',
        `/v1.51/events?${String(new URLSearchParams({ since: '1577826000.5', filters: JSON.stringify(filters) }))}`,
      ]);
    } finally {
      events.destroy();
    }
  });
});

describe('docker.watch() fails before the stream opens', () => {
  test('a signal that is already aborted rejects watch() with its reason, and sends no request', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const reason = new Error('the caller stopped waiting');

    // Act
    const watching = docker.watch({ signal: AbortSignal.abort(reason) });

    // Assert
    await assert.rejects(watching, (error: unknown) => error === reason);
    assert.deepEqual(engine.paths, ['/_ping']);
  });
});

describe('docker.watch() closes the connection of its stream', () => {
  test('a destroy of the stream after find() gave its event closes the connection of the stream', async () => {
    // Arrange: the engine writes one event and keeps its answer open.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const eventsClosed = new Latch();
    await using engine = await eventsEngine(
      scratch.path,
      (request, response) => {
        request.socket.once('close', () => eventsClosed.open());
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write(line({ Type: 'container', Action: 'destroy' }));
      },
    );
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const events = await docker.watch();
    const found: unknown = await events.find(
      (event: EventMessage) => event.Action === 'destroy',
    );

    // Act: after its match, find() destroys the stream only at the next event.
    events.destroy();

    // Assert
    assert.partialDeepStrictEqual(found, { Action: 'destroy' });
    await eventsClosed.wait();
  });
});
