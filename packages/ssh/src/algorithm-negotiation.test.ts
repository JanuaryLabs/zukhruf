import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Socket, createServer } from 'node:net';

import { createClock } from '@sinonjs/fake-timers';
import ssh2 from 'ssh2';

import { test } from '@zukhruf/parameterized-test';

import { AlgorithmNegotiationError, Client } from './index.ts';
import { hostKey } from './testing/host-key.ts';

/** The eight name-lists of a KEXINIT that the key exchange negotiates, in the order of RFC 4253 §7.1: key exchange, host key, the ciphers, the MACs and the compressions, each client to server first. */
type NameLists = readonly (readonly string[])[];

/** The first eight name-lists of the KEXINIT payload of the client's first packet, which follows its version line: the packet is in the clear (RFC 4253 §6), and the lists start after the message number and the cookie. The socket stays open. */
function readClientKexInit(socket: Socket): Promise<NameLists> {
  const read = Promise.withResolvers<NameLists>();
  let received = Buffer.alloc(0);
  const onData = (chunk: Buffer): void => {
    received = Buffer.concat([received, chunk]);
    const start = received.indexOf('\r\n') + 2;
    if (start === 1 || received.length < start + 4) return;
    const length = received.readUInt32BE(start);
    if (received.length < start + 4 + length) return;
    socket.off('data', onData);
    const lists: string[][] = [];
    let offset = start + 4 + 1 + 1 + 16;
    for (let index = 0; index < 8; index++) {
      const size = received.readUInt32BE(offset);
      const list = received.toString('utf8', offset + 4, offset + 4 + size);
      lists.push(list === '' ? [] : list.split(','));
      offset += 4 + size;
    }
    read.resolve(lists);
  };
  socket.on('data', onData);
  socket.once('close', () =>
    read.reject(new Error('the client closed before its KEXINIT')),
  );
  return read.promise;
}

/** A KEXINIT packet in the clear with these name-lists, empty languages, and no guessed packet. */
function kexInitPacket(lists: NameLists): Buffer {
  const fields = [...lists, [], []].map((list) => {
    const names = Buffer.from(list.join(','));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(names.length);
    return Buffer.concat([size, names]);
  });
  const payload = Buffer.concat([
    Buffer.from([20]),
    Buffer.alloc(16),
    ...fields,
    Buffer.alloc(1 + 4),
  ]);
  const padding = 8 - ((4 + 1 + payload.length) % 8) + 8;
  const packet = Buffer.alloc(4 + 1 + payload.length + padding);
  packet.writeUInt32BE(1 + payload.length + padding, 0);
  packet[4] = padding;
  payload.copy(packet, 5);
  return packet;
}

/** A list as Go's `%q` prints a []string of ASCII names. */
function goQuoted(list: readonly string[]): string {
  return `[${list.map((name) => JSON.stringify(name)).join(' ')}]`;
}

const notOffered = ['none-of-yours@test'];
const blockCipher = ['aes128-ctr'];

void test.each(
  [
    {
      what: 'key exchange',
      index: 0,
      server: (client: NameLists) => client.with(0, notOffered),
    },
    {
      what: 'host key',
      index: 1,
      server: (client: NameLists) => client.with(1, notOffered),
    },
    {
      what: 'client to server cipher',
      index: 2,
      server: (client: NameLists) => client.with(2, notOffered),
    },
    {
      what: 'server to client cipher',
      index: 3,
      server: (client: NameLists) => client.with(3, notOffered),
    },
    {
      what: 'client to server MAC',
      index: 4,
      server: (client: NameLists) =>
        client.with(2, blockCipher).with(3, blockCipher).with(4, notOffered),
    },
    {
      what: 'server to client MAC',
      index: 5,
      server: (client: NameLists) =>
        client.with(2, blockCipher).with(3, blockCipher).with(5, notOffered),
    },
    {
      what: 'client to server compression',
      index: 6,
      server: (client: NameLists) => client.with(6, []),
    },
    {
      what: 'server to client compression',
      index: 7,
      server: (client: NameLists) => client.with(7, ['"quoted"@test', 'x']),
    },
  ],
  ({ what, index, server: offer }) =>
    test(`a server that offers no ${what} that the client offers rejects the dial with AlgorithmNegotiationError, whose message is Go's, ssh: handshake failed: ssh: no common algorithm for ${what}; we offered: the client's list, peer offered: the server's list`, async () => {
      // Arrange
      const offered = Promise.withResolvers<{
        client: NameLists;
        server: NameLists;
      }>();
      const server = createServer((socket) => {
        socket.on('error', () => {});
        socket.write('SSH-2.0-test\r\n');
        readClientKexInit(socket).then((client) => {
          const lists = offer(client);
          offered.resolve({ client, server: lists });
          socket.write(kexInitPacket(lists));
        }, offered.reject);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        assert.ok(address !== null && typeof address === 'object');

        // Act
        const dialing = Client.dial(`127.0.0.1:${address.port}`, {
          user: 'test',
          auth: [{ type: 'password', password: 'test' }],
          hostKey: () => undefined,
          clock: createClock(),
        });

        // Assert
        const settled = await dialing.then(
          () => assert.fail('the dial resolved'),
          (error: unknown) => error,
        );
        const lists = await offered.promise;
        const ours = lists.client[index];
        const peers = lists.server[index];
        assert.ok(ours !== undefined && peers !== undefined);
        assert.ok(
          settled instanceof AlgorithmNegotiationError,
          String(settled),
        );
        assert.equal(
          settled.message,
          `ssh: handshake failed: ssh: no common algorithm for ${what}; we offered: ${goQuoted(ours)}, peer offered: ${goQuoted(peers)}`,
        );
        assert.equal(settled.what, what);
        assert.deepEqual(settled.supportedAlgorithms, ours);
        assert.deepEqual(settled.requestedAlgorithms, peers);
      } finally {
        server.close();
      }
    }),
);

void test("a server with no host key algorithm of the client's hostKeyAlgorithms rejects the dial with Go's text, the client's list and the server's", async () => {
  // Arrange
  const server = new ssh2.Server({ hostKeys: [hostKey()] }, (connection) => {
    connection.on('error', () => {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');

    // Act
    const dialing = Client.dial(`127.0.0.1:${address.port}`, {
      user: 'test',
      auth: [{ type: 'password', password: 'test' }],
      hostKey: () => undefined,
      hostKeyAlgorithms: ['ssh-ed25519'],
      clock: createClock(),
    });

    // Assert
    await assert.rejects(dialing, {
      name: 'AlgorithmNegotiationError',
      message:
        'ssh: handshake failed: ssh: no common algorithm for host key; we offered: ["ssh-ed25519"], peer offered: ["ecdsa-sha2-nistp256"]',
    });
  } finally {
    server.close();
  }
});
