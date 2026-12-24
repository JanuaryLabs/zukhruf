import assert from 'node:assert/strict';

import { createClock } from '@sinonjs/fake-timers';
import ssh2 from 'ssh2';

import { Latch } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';

import {
  type AuthMethod,
  AuthenticationError,
  Client,
  type Prompt,
  ServerAuthError,
  type ServerConfig,
  ServerConn,
} from './index.ts';
import { hostKey } from './testing/host-key.ts';
import { type SshClientRig, startSshClientRig } from './testing/ssh-client.ts';

const noSsh =
  process.platform === 'win32'
    ? 'the rig makes its keys with ssh-keygen in /tmp'
    : false;

/** Our server on the port of a rig: each connection handshakes with `config` and the host key of the rig, and stays open until the client closes it. A client that fails to log in and closes the connection ends its handler, and its ServerAuthError goes to `failures`. */
async function startServer(
  config: Omit<ServerConfig, 'hostKeys'>,
  failures: ServerAuthError[] = [],
): Promise<SshClientRig> {
  const rig = await startSshClientRig(async (socket) => {
    const conn = await ServerConn.handshake(socket, {
      ...config,
      hostKeys: [rig.hostKey],
    }).catch((error: unknown) => {
      if (error instanceof ServerAuthError) {
        failures.push(error);
        return undefined;
      }
      throw error;
    });
    if (conn === undefined) return;
    await using _conn = conn;
    for await (const channel of conn.channels()) channel.reject();
  });
  return rig;
}

function dial(rig: SshClientRig, auth: readonly AuthMethod[]): Promise<Client> {
  return Client.dial(`127.0.0.1:${rig.port}`, {
    user: 'test',
    auth,
    hostKey: () => {},
    clock: createClock(),
  });
}

/** The error that `dialed` rejects with. A client that logged in instead is closed, so that the rig does not wait for it, and the result is 'logged in'. */
function refusalOf(dialed: Promise<Client>): Promise<unknown> {
  return dialed.then(
    async (client) => {
      await client.close();
      return 'logged in';
    },
    (error: unknown) => error,
  );
}

test(
  "keyboard-interactive: respond that rejects fails the dial with Go's ssh: handshake failed: and its message, whose cause is its error",
  { skip: noSsh },
  async () => {
    // Arrange
    await using rig = await startServer({
      keyboardInteractive: async (_user, ask) => {
        await ask([{ prompt: 'Code: ', echo: false }]);
      },
    });
    const refusal = new Error('no code at hand');

    // Act
    const refused = await refusalOf(
      dial(rig, [
        {
          type: 'keyboard-interactive',
          respond: () => Promise.reject(refusal),
        },
      ]),
    );

    // Assert
    assert.ok(Error.isError(refused), String(refused));
    assert.equal(refused.message, 'ssh: handshake failed: no code at hand');
    assert.equal(refused.cause, refusal);
  },
);

void test.each([['424242'], ['ezz', '424242', 'extra']], (answers) =>
  test(
    `keyboard-interactive: ${answers.length} answers to 2 prompts fail the dial, and the server gets none of them`,
    { skip: noSsh },
    async () => {
      // Arrange
      const received: (readonly string[])[] = [];
      await using rig = await startServer({
        keyboardInteractive: async (_user, ask) => {
          received.push(
            await ask([
              { prompt: 'User: ', echo: true },
              { prompt: 'Code: ', echo: false },
            ]),
          );
        },
      });

      // Act
      const refused = await refusalOf(
        dial(rig, [
          { type: 'keyboard-interactive', respond: async () => answers },
        ]),
      );

      // Assert
      assert.ok(Error.isError(refused), String(refused));
      assert.equal(
        refused.message,
        `ssh: handshake failed: ssh: incorrect number of answers from keyboard-interactive callback ${answers.length} (expected 2)`,
      );
      assert.deepEqual(received, []);
    },
  ),
);

test(
  'a method that the server does not list is skipped, and a refused password rejects the dial with AuthenticationError, which lists the methods tried and the methods of the server',
  { skip: noSsh },
  async () => {
    // Arrange
    const passwords: string[] = [];
    await using rig = await startServer({
      password: (_user, password) => {
        passwords.push(password);
        throw new Error('wrong password');
      },
    });
    const responded: (readonly Prompt[])[] = [];

    // Act
    const refused = await refusalOf(
      dial(rig, [
        {
          type: 'keyboard-interactive',
          respond: async (prompts) => {
            responded.push(prompts);
            return [];
          },
        },
        { type: 'password', password: 'wrong' },
      ]),
    );

    // Assert
    assert.ok(refused instanceof AuthenticationError, String(refused));
    assert.deepEqual(refused.attempted, ['none', 'password']);
    assert.deepEqual(refused.allowed, ['password']);
    assert.deepEqual(passwords, ['wrong']);
    assert.deepEqual(responded, []);
  },
);

test(
  'the methods go in the order of the config, not of the server: a refused keyboard-interactive goes on to password, which logs in',
  { skip: noSsh },
  async () => {
    // Arrange
    const tried: string[] = [];
    await using rig = await startServer({
      password: (_user, password) => {
        tried.push('password');
        if (password !== 'open') throw new Error('wrong password');
      },
      keyboardInteractive: async (_user, ask) => {
        tried.push('keyboard-interactive');
        await ask([{ prompt: 'Code: ', echo: false }]);
        throw new Error('wrong code');
      },
    });

    // Act
    await using _client = await dial(rig, [
      { type: 'keyboard-interactive', respond: async () => ['000000'] },
      { type: 'password', password: 'open' },
    ]);

    // Assert
    assert.deepEqual(tried, ['keyboard-interactive', 'password']);
  },
);

test(
  'password: the password callback of the server gets the user and the password, and logs in',
  { skip: noSsh },
  async () => {
    // Arrange
    const logins: [string, string][] = [];
    await using rig = await startServer({
      password: (user, password) => {
        logins.push([user, password]);
      },
    });

    // Act
    await using _client = await dial(rig, [
      { type: 'password', password: 'open sesame' },
    ]);

    // Assert
    assert.deepEqual(logins, [['test', 'open sesame']]);
  },
);

test(
  'keyboard-interactive: respond gets the prompts of the server with their echo, and its answers reach the server, which logs in',
  { skip: noSsh },
  async () => {
    // Arrange
    const received: (readonly string[])[] = [];
    await using rig = await startServer({
      keyboardInteractive: async (_user, ask) => {
        const answers = await ask([
          { prompt: 'User: ', echo: true },
          { prompt: 'Code: ', echo: false },
        ]);
        received.push(answers);
        if (answers[1] !== '424242') throw new Error('wrong code');
      },
    });
    const responded: (readonly Prompt[])[] = [];

    // Act
    await using _client = await dial(rig, [
      {
        type: 'keyboard-interactive',
        respond: async (prompts) => {
          responded.push(prompts);
          return ['ezz', '424242'];
        },
      },
    ]);

    // Assert
    assert.deepEqual(responded, [
      [
        { prompt: 'User: ', echo: true },
        { prompt: 'Code: ', echo: false },
      ],
    ]);
    assert.deepEqual(received, [['ezz', '424242']]);
  },
);

test(
  'keyboard-interactive: respond answers each round of the server, and a round with zero prompts gets zero answers without respond',
  { skip: noSsh },
  async () => {
    // Arrange
    const received: (readonly string[])[] = [];
    await using rig = await startServer({
      keyboardInteractive: async (_user, ask) => {
        received.push(await ask([{ prompt: 'User: ', echo: true }]));
        received.push(await ask([]));
        received.push(await ask([{ prompt: 'Code: ', echo: false }]));
        if (received.at(-1)?.[0] !== '424242') throw new Error('wrong code');
      },
    });
    const responded: string[][] = [];

    // Act
    await using _client = await dial(rig, [
      {
        type: 'keyboard-interactive',
        respond: async (prompts) => {
          responded.push(prompts.map(({ prompt }) => prompt));
          return prompts.map(({ prompt }) =>
            prompt === 'User: ' ? 'ezz' : '424242',
          );
        },
      },
    ]);

    // Assert
    assert.deepEqual(responded, [['User: '], ['Code: ']]);
    assert.deepEqual(received, [['ezz'], [], ['424242']]);
  },
);

/** Sends the requests of `methods` in order with ssh2's client, also those that the server does not list, and closes the connection after it logs in or after the last refusal. */
async function attempt(
  rig: SshClientRig,
  methods: readonly ssh2.AnyAuthMethod[],
): Promise<'logged in' | 'refused'> {
  const client = new ssh2.Client();
  const outcome: { loggedIn: boolean } = { loggedIn: false };
  const closed = new Latch();
  // The client fails with 'All configured authentication methods failed'
  // after the last refusal.
  client.on('error', () => {});
  client.on('ready', () => {
    outcome.loggedIn = true;
    client.end();
  });
  client.on('close', () => closed.open());
  client.connect({
    host: '127.0.0.1',
    port: rig.port,
    username: 'test',
    authHandler: [...methods],
  });
  await closed.wait();
  return outcome.loggedIn ? 'logged in' : 'refused';
}

test(
  "a refused password, and a client that then closes the connection, reject the handshake with ServerAuthError, whose entries are Go's ssh: no auth passed yet for none and the error of the callback itself",
  { skip: noSsh },
  async () => {
    // Arrange
    const refusal = new Error('wrong password');
    const failures: ServerAuthError[] = [];
    await using rig = await startServer(
      {
        password: () => {
          throw refusal;
        },
      },
      failures,
    );

    // Act
    const refused = await refusalOf(
      dial(rig, [{ type: 'password', password: 'wrong' }]),
    );
    await rig.handled();

    // Assert
    assert.ok(refused instanceof AuthenticationError, String(refused));
    assert.equal(failures.length, 1);
    const [failure] = failures;
    assert.ok(failure instanceof AggregateError);
    assert.equal(failure.name, 'ServerAuthError');
    assert.equal(failure.message, '[ssh: no auth passed yet, wrong password]');
    const entries: unknown[] = failure.errors;
    assert.equal(entries.length, 2);
    const [none, password] = entries;
    assert.ok(Error.isError(none), String(none));
    assert.equal(none.message, 'ssh: no auth passed yet');
    assert.equal(password, refusal);
  },
);

void test.each(
  [
    {
      method: 'password',
      request: { type: 'password', username: 'test', password: 'open' },
      entry: 'ssh: password auth not configured',
    },
    {
      method: 'keyboard-interactive',
      request: {
        type: 'keyboard-interactive',
        username: 'test',
        prompt: (_name, _instructions, _lang, _prompts, finish) => finish([]),
      },
      entry: 'ssh: keyboard-interactive auth not configured',
    },
    {
      method: 'publickey',
      request: { type: 'publickey', username: 'test', key: hostKey() },
      entry: 'ssh: publickey auth not configured',
    },
    {
      method: 'hostbased',
      request: {
        type: 'hostbased',
        username: 'test',
        key: hostKey(),
        localHostname: 'client.example.com',
        localUsername: 'test',
      },
      entry: 'ssh: unknown method "hostbased"',
    },
  ] satisfies {
    method: string;
    request: ssh2.AnyAuthMethod;
    entry: string;
  }[],
  ({ method, request, entry }) =>
    test(
      `a ${method} request to a server with no callback for it is refused with Go's entry ${entry}`,
      { skip: noSsh },
      async () => {
        // Arrange
        const failures: ServerAuthError[] = [];
        await using rig = await startServer({}, failures);

        // Act
        const outcome = await attempt(rig, [
          { type: 'none', username: 'test' },
          request,
        ]);
        await rig.handled();

        // Assert
        assert.equal(outcome, 'refused');
        assert.deepEqual(
          failures.map(({ message }) => message),
          [`[ssh: no auth passed yet, ${entry}]`],
        );
      },
    ),
);

test(
  'a callback that throws refuses only its attempt: the handshake goes on, and the next attempt logs in',
  { skip: noSsh },
  async () => {
    // Arrange
    const failures: ServerAuthError[] = [];
    await using rig = await startServer(
      {
        password: (_user, password) => {
          if (password !== 'open') throw new Error('the store is down');
        },
      },
      failures,
    );

    // Act
    const outcome = await attempt(rig, [
      { type: 'password', username: 'test', password: 'closed' },
      { type: 'password', username: 'test', password: 'open' },
    ]);
    await rig.handled();

    // Assert
    assert.equal(outcome, 'logged in');
    assert.deepEqual(failures, []);
  },
);

void test.each<{
  readonly returns: string;
  readonly password: NonNullable<ServerConfig['password']>;
}>(
  [
    {
      returns: 'false',
      // @ts-expect-error a callback refuses by throwing; a false that it returns allows the login
      password: () => false,
    },
    {
      returns: 'true',
      // @ts-expect-error a callback allows by returning nothing
      password: () => true,
    },
    {
      returns: 'a promise of false',
      // @ts-expect-error an async callback refuses by rejecting
      password: async () => false,
    },
  ],
  ({ returns, password }) =>
    test(
      `a password callback that returns ${returns} does not compile, as it allows the login whatever it returns`,
      { skip: noSsh },
      async () => {
        // Arrange
        await using rig = await startServer({ password });

        // Act
        const outcome = await refusalOf(
          dial(rig, [{ type: 'password', password: 'any' }]),
        );

        // Assert
        assert.equal(outcome, 'logged in');
      },
    ),
);
