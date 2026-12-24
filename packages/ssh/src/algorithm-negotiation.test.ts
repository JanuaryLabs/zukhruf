import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { type Socket, createServer } from 'node:net';

import { createClock } from '@sinonjs/fake-timers';
import ssh2 from 'ssh2';

import { test } from '@zukhruf/parameterized-test';

import {
  AlgorithmNegotiationError,
  Client,
  PrivateKey,
  ServerConn,
} from './index.ts';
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
        assert.ok(address instanceof Object);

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
        assert.ok(ours);
        assert.ok(peers);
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
    assert.ok(address instanceof Object);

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

/** The name-lists of an ssh2 1.17.0 KexInit, by kind (lib/protocol/kex.js:1647-1700). */
interface OfferLists {
  readonly kex: { readonly array: readonly string[] };
  readonly cs: Record<
    'cipher' | 'mac' | 'compress',
    { readonly array: readonly string[] }
  >;
  readonly sc: Record<
    'cipher' | 'mac' | 'compress',
    { readonly array: readonly string[] }
  >;
}

/** The offer of an ssh2 1.17.0 Protocol (lib/protocol/Protocol.js:234), which kexinit() sends at each key exchange (lib/protocol/kex.js:110-111). */
interface OfferingProtocol {
  _offer: { readonly lists: OfferLists };
}

function isOffer(value: unknown): value is OfferingProtocol['_offer'] {
  return value instanceof Object && 'lists' in value;
}

/** A new KexInit of ssh2 1.17.0 with these name-lists (lib/protocol/kex.js:1642, exported at :1869). */
function newKexInit(lists: object): OfferingProtocol['_offer'] {
  const kex: unknown = createRequire(import.meta.url)(
    'ssh2/lib/protocol/kex.js',
  );
  assert.ok(kex instanceof Object);
  assert.ok('KexInit' in kex);
  assert.ok(kex.KexInit instanceof Function);
  const offer: unknown = Reflect.construct(kex.KexInit, [lists]);
  assert.ok(isOffer(offer));
  return offer;
}

void test("a server that starts a rekey after the connection is ready with no host key algorithm of the client's ends the client with AlgorithmNegotiationError, which wait() rejects with Go's text and no handshake prefix", async () => {
  // Arrange
  const server = new ssh2.Server({ hostKeys: [hostKey()] }, (connection) => {
    connection.on('error', () => {});
    connection.on('authentication', (context) => context.accept());
    connection.once('ready', () => {
      const protocol: OfferingProtocol = Reflect.get(connection, '_protocol');
      const { kex, cs, sc } = protocol._offer.lists;
      const direction = (lists: OfferLists['cs']) => ({
        cipher: lists.cipher.array,
        mac: lists.mac.array,
        compress: lists.compress.array,
        lang: [],
      });
      protocol._offer = newKexInit({
        kex: kex.array,
        serverHostKey: ['ssh-ed25519'],
        cs: direction(cs),
        sc: direction(sc),
      });
      connection.rekey();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address instanceof Object);
    await using client = await Client.dial(`127.0.0.1:${address.port}`, {
      user: 'test',
      auth: [{ type: 'password', password: 'test' }],
      hostKey: () => undefined,
      hostKeyAlgorithms: ['ecdsa-sha2-nistp256'],
      clock: createClock(),
    });

    // Act
    const ended = await client.wait().then(
      () => assert.fail('wait() resolved'),
      (error: unknown) => error,
    );

    // Assert
    assert.ok(ended instanceof AlgorithmNegotiationError, String(ended));
    assert.equal(
      ended.message,
      'ssh: no common algorithm for host key; we offered: ["ecdsa-sha2-nistp256"], peer offered: ["ssh-ed25519"]',
    );
    assert.equal(ended.what, 'host key');
    assert.deepEqual(ended.supportedAlgorithms, ['ecdsa-sha2-nistp256']);
    assert.deepEqual(ended.requestedAlgorithms, ['ssh-ed25519']);
  } finally {
    server.close();
  }
});

void test("a client that offers no host key algorithm of the server's rejects ServerConn.handshake with AlgorithmNegotiationError, the server's names as ours and the client's as the peer's, without a prefix, as Go's NewServerConn returns it", async () => {
  // Arrange
  const handshake = Promise.withResolvers<ServerConn>();
  const server = createServer((socket) => {
    ServerConn.handshake(socket, {
      hostKeys: [PrivateKey.parse(Buffer.from(hostKey()))],
      password: () => {},
    }).then(handshake.resolve, handshake.reject);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address instanceof Object);

    // Act
    const dialing = Client.dial(`127.0.0.1:${address.port}`, {
      user: 'test',
      auth: [{ type: 'password', password: 'test' }],
      hostKey: () => undefined,
      hostKeyAlgorithms: ['ssh-ed25519'],
      clock: createClock(),
    });

    // Assert
    const [settled] = await Promise.allSettled([handshake.promise, dialing]);
    assert.equal(settled.status, 'rejected');
    const error: unknown = settled.reason;
    assert.ok(error instanceof AlgorithmNegotiationError, String(error));
    assert.equal(
      error.message,
      'ssh: no common algorithm for host key; we offered: ["ecdsa-sha2-nistp256"], peer offered: ["ssh-ed25519"]',
    );
    assert.equal(error.what, 'host key');
    assert.deepEqual(error.supportedAlgorithms, ['ecdsa-sha2-nistp256']);
    assert.deepEqual(error.requestedAlgorithms, ['ssh-ed25519']);
  } finally {
    server.close();
  }
});
