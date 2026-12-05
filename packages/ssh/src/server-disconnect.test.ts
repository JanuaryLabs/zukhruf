import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';

import { createClock } from '@sinonjs/fake-timers';
import ssh2 from 'ssh2';

import { test } from '@zukhruf/parameterized-test';

import { Client } from './index.ts';

/**
 * The parts of an ssh2 1.17.0 Protocol that its disconnect() uses to send
 * SSH_MSG_DISCONNECT (lib/protocol/Protocol.js:324-342). disconnect() sends
 * an empty description, so the test writes the packet itself.
 */
interface ServerProtocol {
  readonly _packetRW: {
    readonly write: {
      readonly allocStart: number;
      alloc(length: number): Buffer;
      finalize(packet: Buffer): Buffer;
    };
  };
  readonly _cipher: { encrypt(packet: Buffer): void };
}

/** Sends SSH_MSG_DISCONNECT (RFC 4253 §11.1) on the connection, as a server on golang.org/x/crypto/ssh or OpenSSH sends it, with a description. */
function sendDisconnect(
  connection: ssh2.Connection,
  reason: number,
  description: string,
): void {
  const protocol: ServerProtocol = Reflect.get(connection, '_protocol');
  const text = Buffer.from(description);
  const write = protocol._packetRW.write;
  const start = write.allocStart;
  const packet = write.alloc(1 + 4 + 4 + text.length + 4);
  packet[start] = 1;
  packet.writeUInt32BE(reason, start + 1);
  packet.writeUInt32BE(text.length, start + 5);
  text.copy(packet, start + 9);
  packet.writeUInt32BE(0, start + 9 + text.length);
  // After the key exchange, ssh2's sendPacket is this encrypt
  // (lib/protocol/utils.js:343-355).
  protocol._cipher.encrypt(write.finalize(packet));
}

void test.each(
  [
    {
      name: 'SSH_DISCONNECT_BY_APPLICATION, for which ssh2 emits no error',
      reason: 11,
      description: 'the server shuts down',
      message: 'ssh: disconnect, reason 11: "the server shuts down"',
    },
    {
      name: 'SSH_DISCONNECT_PROTOCOL_ERROR, for which ssh2 emits an error with its own text',
      reason: 2,
      description: 'a "bad" packet\n\u0007\u0001\u007f\u200b\u{e0001}é',
      message: String.raw`ssh: disconnect, reason 2: "a \"bad\" packet\n\a\x01\x7f\u200b\U000e0001é"`,
    },
  ],
  ({ name, reason, description, message }) =>
    test(`when the server sends SSH_MSG_DISCONNECT with ${name}, wait() rejects with Go's text: the reason code and the description that Go's %q quotes`, async () => {
      // Arrange
      const server = new ssh2.Server(
        { hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] },
        (connection) => {
          connection.on('error', () => {});
          connection.on('authentication', (context) => context.accept());
          connection.once('ready', () =>
            sendDisconnect(connection, reason, description),
          );
        },
      );
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        assert.ok(address !== null && typeof address === 'object');

        // Act
        await using client = await Client.dial(`127.0.0.1:${address.port}`, {
          user: 'test',
          auth: [{ type: 'password', password: 'test' }],
          hostKey: () => undefined,
          clock: createClock(),
        });

        // Assert
        await assert.rejects(client.wait(), { message });
      } finally {
        server.close();
      }
    }),
);

void test.each(
  [
    {
      name: 'SSH_DISCONNECT_BY_APPLICATION, for which ssh2 emits no error',
      reason: 11,
      description: 'the server shuts down',
      message:
        'ssh: handshake failed: ssh: disconnect, reason 11: "the server shuts down"',
      disconnect: 'ssh: disconnect, reason 11: "the server shuts down"',
    },
    {
      name: 'SSH_DISCONNECT_NO_MORE_AUTH_METHODS_AVAILABLE, for which ssh2 emits an error with its own text',
      reason: 14,
      description: 'no "more" methods\n',
      message: String.raw`ssh: handshake failed: ssh: disconnect, reason 14: "no \"more\" methods\n"`,
      disconnect: String.raw`ssh: disconnect, reason 14: "no \"more\" methods\n"`,
    },
  ],
  ({ name, reason, description, message, disconnect }) =>
    test(`when the server sends SSH_MSG_DISCONNECT with ${name} before the user authentication ends, the dial rejects with Go's text, ssh: handshake failed: and the disconnect, whose cause is the disconnect`, async () => {
      // Arrange
      const { privateKey } = generateKeyPairSync('ec', {
        namedCurve: 'P-256',
        privateKeyEncoding: { type: 'sec1', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      });
      const server = new ssh2.Server(
        { hostKeys: [privateKey] },
        (connection) => {
          connection.on('error', () => {});
          connection.once('authentication', () =>
            sendDisconnect(connection, reason, description),
          );
        },
      );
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
        await assert.rejects(dialing, {
          message,
          cause: new Error(disconnect),
        });
      } finally {
        server.close();
      }
    }),
);

void test("when the server sends SSH_MSG_DISCONNECT in place of its KEXINIT, during the key exchange, the dial rejects with Go's text, ssh: handshake failed: and the disconnect", async () => {
  // Arrange
  // An SSH_MSG_DISCONNECT packet in the clear (RFC 4253 §6), with
  // SSH_DISCONNECT_KEY_EXCHANGE_FAILED, as a server sends it before keys exist.
  const description = Buffer.from('no common "kex"');
  const payload = Buffer.alloc(1 + 4 + 4 + description.length + 4);
  payload[0] = 1;
  payload.writeUInt32BE(3, 1);
  payload.writeUInt32BE(description.length, 5);
  description.copy(payload, 9);
  const padding = 8 - ((4 + 1 + payload.length) % 8) + 8;
  const packet = Buffer.alloc(4 + 1 + payload.length + padding);
  packet.writeUInt32BE(1 + payload.length + padding, 0);
  packet[4] = padding;
  payload.copy(packet, 5);
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.write('SSH-2.0-test\r\n');
    socket.once('data', () => socket.write(packet));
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
    await assert.rejects(dialing, {
      message: String.raw`ssh: handshake failed: ssh: disconnect, reason 3: "no common \"kex\""`,
    });
  } finally {
    server.close();
  }
});
