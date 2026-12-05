import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type Server, type Socket, createServer } from 'node:net';

import { createClock } from '@sinonjs/fake-timers';
import ssh2 from 'ssh2';

import { test } from '@zukhruf/parameterized-test';

import {
  AuthenticationError,
  Client,
  type ClientConfig,
  PublicKey,
} from './index.ts';
import { KeyError, KnownHosts, RevokedError } from './knownhosts.ts';
import { hostKey } from './testing/host-key.ts';

/** Listens on a free port of 127.0.0.1 until disposal. */
async function serve(
  server: ssh2.Server | Server,
): Promise<AsyncDisposable & { readonly port: number }> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    port: address.port,
    async [Symbol.asyncDispose]() {
      server.close();
    },
  };
}

/** An ssh2 server whose host key is a new P-256 key, and that refuses every auth method but password, and every password. */
function refusingServer(): ssh2.Server {
  return new ssh2.Server({ hostKeys: [hostKey()] }, (connection) => {
    connection.on('error', () => {});
    connection.on('authentication', (context) => context.reject(['password']));
  });
}

function dial(port: number, config: Partial<ClientConfig> = {}) {
  return Client.dial(`127.0.0.1:${port}`, {
    user: 'test',
    auth: [{ type: 'password', password: 'test' }],
    hostKey: () => undefined,
    clock: createClock(),
    ...config,
  });
}

void test("a server that refuses every auth method rejects the dial with AuthenticationError, whose message is Go's, ssh: handshake failed: and the refusal", async () => {
  // Arrange
  await using server = await serve(refusingServer());

  // Act
  const dialing = dial(server.port);

  // Assert
  await assert.rejects(dialing, (error) => {
    assert.ok(error instanceof AuthenticationError, String(error));
    assert.equal(
      error.message,
      'ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], the server allows [password]',
    );
    assert.deepEqual(error.attempted, ['none', 'password']);
    assert.deepEqual(error.allowed, ['password']);
    return true;
  });
});

void test.each(
  [
    {
      name: 'hostKey',
      config: (thrown: Error): Partial<ClientConfig> => ({
        hostKey: () => {
          throw thrown;
        },
      }),
    },
    {
      name: 'the signers of a publickey method',
      config: (thrown: Error): Partial<ClientConfig> => ({
        auth: [
          {
            type: 'publickey',
            signers: () => Promise.reject(thrown),
          },
        ],
      }),
    },
    {
      name: 'the respond of a keyboard-interactive method',
      config: (thrown: Error): Partial<ClientConfig> => ({
        auth: [
          {
            type: 'keyboard-interactive',
            respond: () => Promise.reject(thrown),
          },
        ],
      }),
    },
  ],
  ({ name, config }) =>
    test(`the same error of ${name} on two dials rejects each with a new Error, Go's ssh: handshake failed: and its message once, whose cause it is, and leaves the error of the caller as it is`, async () => {
      // Arrange
      const server = new ssh2.Server(
        { hostKeys: [hostKey()] },
        (connection) => {
          connection.on('error', () => {});
          connection.on('authentication', (context) => {
            if (context.method !== 'keyboard-interactive') {
              context.reject(['publickey', 'keyboard-interactive']);
              return;
            }
            context.prompt([{ prompt: 'Code: ', echo: false }], () =>
              context.reject(),
            );
          });
        },
      );
      await using listening = await serve(server);
      const cause = new Error('the cause');
      const thrown = new Error('the callback refused', { cause });

      // Act
      const refusals = await Promise.all(
        [1, 2].map(() =>
          dial(listening.port, config(thrown)).then(
            async (client) => {
              await client.close();
              return 'logged in';
            },
            (error: unknown) => error,
          ),
        ),
      );

      // Assert
      for (const refused of refusals) {
        assert.ok(Error.isError(refused), String(refused));
        assert.notEqual(refused, thrown);
        assert.equal(
          refused.message,
          'ssh: handshake failed: the callback refused',
        );
        assert.equal(refused.cause, thrown);
      }
      assert.equal(thrown.message, 'the callback refused');
      assert.equal(thrown.cause, cause);
    }),
);

void test("a hostKey of KnownHosts that does not know the key rejects the dial with a new KeyError, Go's ssh: handshake failed: and the message of the KeyError of KnownHosts, which is its cause", async () => {
  // Arrange
  await using server = await serve(refusingServer());
  const knownHosts = await KnownHosts.read([]);

  // Act
  const dialing = dial(server.port, {
    hostKey: (hostname, port, key) => knownHosts.check(hostname, port, key),
  });

  // Assert
  await assert.rejects(dialing, (error) => {
    assert.ok(error instanceof KeyError, String(error));
    assert.equal(
      error.message,
      `ssh: handshake failed: knownhosts: the host key of [127.0.0.1]:${server.port} is unknown`,
    );
    assert.deepEqual(error.want, []);
    assert.ok(error.cause instanceof KeyError);
    assert.equal(
      error.cause.message,
      `knownhosts: the host key of [127.0.0.1]:${server.port} is unknown`,
    );
    return true;
  });
});

void test.each(
  [
    { name: 'KeyError', thrown: () => new KeyError('[127.0.0.1]:22', []) },
    {
      name: 'RevokedError',
      thrown: () => {
        const parsed = ssh2.utils.parseKey(hostKey());
        assert.ok(!Error.isError(parsed));
        return new RevokedError('[127.0.0.1]:22', {
          key: PublicKey.parse(parsed.getPublicSSH()),
          file: 'known_hosts',
          line: 1,
        });
      },
    },
  ],
  ({ name, thrown: make }) =>
    test(`the same ${name} that hostKey throws on two dials rejects each with a new ${name} with its fields, Go's ssh: handshake failed: and its message once, whose cause it is, and leaves it as it is`, async () => {
      // Arrange
      await using server = await serve(refusingServer());
      const thrown = make();
      const message = thrown.message;

      // Act
      const refusals = await Promise.all(
        [1, 2].map(() =>
          dial(server.port, {
            hostKey: () => {
              throw thrown;
            },
          }).then(
            async (client) => {
              await client.close();
              return 'logged in';
            },
            (error: unknown) => error,
          ),
        ),
      );

      // Assert
      for (const refused of refusals) {
        if (thrown instanceof KeyError) {
          assert.ok(refused instanceof KeyError, String(refused));
          assert.equal(refused.want, thrown.want);
        } else {
          assert.ok(refused instanceof RevokedError, String(refused));
          assert.equal(refused.revoked, thrown.revoked);
        }
        assert.notEqual(refused, thrown);
        assert.equal(refused.name, thrown.name);
        assert.equal(refused.message, `ssh: handshake failed: ${message}`);
        assert.equal(refused.cause, thrown);
      }
      assert.equal(thrown.message, message);
      assert.equal(thrown.cause, undefined);
    }),
);

void test("a server with no host key algorithm that the client offers rejects the dial with Go's ssh: handshake failed: before the text of the key exchange", async () => {
  // Arrange
  await using server = await serve(refusingServer());

  // Act
  const dialing = dial(server.port, { hostKeyAlgorithms: ['ssh-ed25519'] });

  // Assert
  await assert.rejects(dialing, {
    message:
      'ssh: handshake failed: Handshake failed: no matching host key format',
  });
});

void test.each(
  [
    {
      name: 'before its banner',
      greet: (socket: Socket) => socket.end(),
      message: 'ssh: handshake failed: Connection lost before handshake',
    },
    {
      name: 'after its banner',
      greet: (socket: Socket) => socket.end('SSH-2.0-test\r\n'),
      message:
        'ssh: handshake failed: ssh: the connection closed before the handshake ended',
    },
  ],
  ({ name, greet, message }) =>
    test(`a server that closes the connection ${name} rejects the dial with Go's ssh: handshake failed: before the text of the close`, async () => {
      // Arrange
      await using server = await serve(
        createServer((socket) => {
          socket.on('error', () => {});
          greet(socket);
        }),
      );

      // Act
      const dialing = dial(server.port);

      // Assert
      await assert.rejects(dialing, { message });
    }),
);

void test("a refused TCP connect rejects the dial with the error of Node.js as it is, as Go's Dial returns the error of net.Dial: the handshake has not begun", async () => {
  // Arrange
  const closed = createServer();
  const port = (await serve(closed)).port;
  closed.close();
  await once(closed, 'close');

  // Act
  const dialing = dial(port);

  // Assert
  await assert.rejects(dialing, {
    code: 'ECONNREFUSED',
    message: `connect ECONNREFUSED 127.0.0.1:${port}`,
  });
});

void test('an error of the connection after the dial resolved is no handshake failure: wait() rejects with the error of Node.js as it is', async () => {
  // Arrange
  const sockets: Socket[] = [];
  const ssh = new ssh2.Server({ hostKeys: [hostKey()] }, (connection) => {
    connection.on('error', () => {});
    connection.on('authentication', (context) => context.accept());
  });
  await using server = await serve(
    createServer((socket) => {
      socket.on('error', () => {});
      sockets.push(socket);
      ssh.injectSocket(socket);
    }),
  );
  await using client = await dial(server.port);

  // Act
  for (const socket of sockets) socket.resetAndDestroy();

  // Assert
  await assert.rejects(client.wait(), {
    code: 'ECONNRESET',
    message: 'read ECONNRESET',
  });
});
