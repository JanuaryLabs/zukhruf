import assert from 'node:assert/strict';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { ContainerNotFoundError, Docker } from './index.ts';
import { fakeEngine } from './testing/fake-engine.ts';

describe('a removal that is already in progress', () => {
  test('when the other removal fails and leaves the container dead, remove() sends a forced removal again and resolves when an inspect gets 404', async (t) => {
    // Arrange: the first DELETE meets a removal in progress, which then fails. A wait for removed never answers.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const deletes: string[] = [];
    let inspects = 0;
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const url = new URL(request.url ?? '', 'http://engine');
        const json = (status: number, body: unknown) => {
          response.writeHead(status, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(body));
        };
        if (request.method === 'DELETE') {
          deletes.push(url.search);
          if (deletes.length === 1) {
            json(409, {
              message: 'removal of container c1 is already in progress',
            });
          } else {
            response.writeHead(204).end();
          }
        } else if (request.method === 'GET') {
          inspects += 1;
          if (deletes.length >= 2) json(404, { message: 'No such container' });
          else {
            json(200, {
              Id: 'c1',
              State: { Status: inspects <= 2 ? 'removing' : 'dead' },
            });
          }
        }
        // Each other request, such as a wait, gets no answer.
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const removing = container.remove({
      v: true,
      signal: t.signal,
    });

    // Assert
    await removing;
    assert.equal(deletes.length, 2);
    const again = new URLSearchParams(deletes[1]);
    assert.equal(again.get('force'), 'true');
    assert.equal(again.get('v'), 'true');
  });
});

describe('container.attach() during a removal', () => {
  test('of a container that is dead rejects with ContainerNotFoundError, as start() does', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const refused = request.method === 'POST';
        response.writeHead(refused ? 409 : 200, {
          'Content-Type': 'application/json',
        });
        response.end(
          JSON.stringify(
            refused
              ? { message: 'container is marked for removal' }
              : { Id: 'c1', State: { Status: 'dead' } },
          ),
        );
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const failures = await Promise.all(
      [container.attach({ stdin: true }), container.start()].map((call) =>
        call.then(
          () => undefined,
          (error: unknown) => error,
        ),
      ),
    );

    // Assert
    for (const failure of failures) {
      assert.ok(failure instanceof ContainerNotFoundError);
      assert.equal(failure.container, 'c1');
    }
  });
});

describe('container.port()', () => {
  test('a binding of each interface gives the IPv4 loopback address before the IPv6 one', async () => {
    // Arrange: the Ports of inspects of Docker Desktop for `-p 80` and
    // `-p '[::]::81'`, with the IPv6 binding of port 80 put first.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url !== '/v1.51/containers/abc/json') {
          response.writeHead(404).end('{"message":"page not found"}');
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            Id: 'abc',
            NetworkSettings: {
              Ports: {
                '80/tcp': [
                  { HostIp: '::', HostPort: '59298' },
                  { HostIp: '0.0.0.0', HostPort: '59298' },
                ],
                '81/tcp': [{ HostIp: '::', HostPort: '59299' }],
                '82/tcp': null,
              },
            },
          }),
        );
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('abc');
    assert.ok(container);

    // Act
    const both = await container.port(80);
    const ipv6 = await container.port(81);
    const exposed = await container.port(82);

    // Assert
    assert.deepEqual(both, { host: '127.0.0.1', port: 59298 });
    assert.deepEqual(ipv6, { host: '::1', port: 59299 });
    assert.equal(exposed, undefined);
  });
});
