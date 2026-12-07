import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import { test } from '@zukhruf/parameterized-test';
import { Command, NodeCommand } from '@zukhruf/process';

import { Entry, KeyringUnavailableError } from './index.ts';

const indexUrl = new URL('./index.ts', import.meta.url);
const packageUrl = new URL('../', import.meta.url);
const manifest: { bin: { keyring: string } } = JSON.parse(
  await readFile(new URL('package.json', packageUrl), 'utf8'),
);
const bin = fileURLToPath(new URL(manifest.bin.keyring, packageUrl));

/** A session bus address with nothing behind it: the Secret Service cannot be reached. */
const noBus = {
  ...process.env,
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent',
};

async function storeSkip(): Promise<string | false> {
  try {
    await new Entry('zukhruf-keyring-test.probe', 'probe').getPassword();
    return false;
  } catch (error) {
    if (error instanceof KeyringUnavailableError) {
      return `this machine has no reachable keyring: ${error.message}`;
    }
    throw error;
  }
}

/** Tests that read and write the real store of this machine. CI has none. */
const needsStore = { skip: await storeSkip() };

/** Only Linux reaches its store through the session bus that DBUS_SESSION_BUS_ADDRESS names. */
const linuxOnly = {
  skip:
    process.platform === 'linux'
      ? false
      : 'only on Linux does an environment variable make the store unreachable',
};

function throwawayService(): string {
  return `zukhruf-keyring-test.${randomUUID()}`;
}

function keyring(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  return new Command(process.execPath, [bin, ...args], {
    env,
    clock: globalThis,
  });
}

describe('Entry', () => {
  void test.each(
    ['plain', 'with spaces, ümlauts and a 🔑', 'line one\nline two'],
    (password) =>
      test(
        `a new Entry of the same service and account reads ${JSON.stringify(password)} after setPassword`,
        needsStore,
        async () => {
          // Arrange
          const service = throwawayService();
          try {
            await new Entry(service, 'account').setPassword(password);

            // Act
            const read = await new Entry(service, 'account').getPassword();

            // Assert
            assert.equal(read, password);
          } finally {
            await new Entry(service, 'account').deleteCredential();
          }
        },
      ),
  );

  test(
    'getPassword resolves undefined when no item exists',
    needsStore,
    async () => {
      // Arrange
      const entry = new Entry(throwawayService(), 'account');

      // Act
      const read = await entry.getPassword();

      // Assert
      assert.strictEqual(read, undefined);
    },
  );

  test(
    'setPassword replaces the value of an existing item',
    needsStore,
    async () => {
      // Arrange
      const entry = new Entry(throwawayService(), 'account');
      try {
        await entry.setPassword('first');

        // Act
        await entry.setPassword('second');

        // Assert
        assert.equal(await entry.getPassword(), 'second');
      } finally {
        await entry.deleteCredential();
      }
    },
  );

  test(
    'the account names the item: two accounts of one service hold their own values',
    needsStore,
    async () => {
      // Arrange
      const service = throwawayService();
      const first = new Entry(service, 'first');
      const second = new Entry(service, 'second');
      try {
        await first.setPassword('one');
        await second.setPassword('two');

        // Act
        const read = [await first.getPassword(), await second.getPassword()];

        // Assert
        assert.deepEqual(read, ['one', 'two']);
      } finally {
        await first.deleteCredential();
        await second.deleteCredential();
      }
    },
  );

  test(
    'deleteCredential resolves true for an item and removes it, then false',
    needsStore,
    async () => {
      // Arrange
      const entry = new Entry(throwawayService(), 'account');
      try {
        await entry.setPassword('value');

        // Act
        const deleted = await entry.deleteCredential();
        const deletedAgain = await entry.deleteCredential();

        // Assert
        assert.deepEqual(
          { deleted, deletedAgain, read: await entry.getPassword() },
          { deleted: true, deletedAgain: false, read: undefined },
        );
      } finally {
        await entry.deleteCredential();
      }
    },
  );

  void test.each(
    [
      {
        method: 'getPassword',
        call: (entry: Entry, signal: AbortSignal) => entry.getPassword(signal),
      },
      {
        method: 'setPassword',
        call: (entry: Entry, signal: AbortSignal) =>
          entry.setPassword('value', signal),
      },
      {
        method: 'deleteCredential',
        call: (entry: Entry, signal: AbortSignal) =>
          entry.deleteCredential(signal),
      },
    ],
    ({ method, call }) =>
      test(
        `${method} rejects with the reason of a signal that aborted before the call, and writes nothing`,
        needsStore,
        async () => {
          // Arrange
          const service = throwawayService();
          const entry = new Entry(service, 'account');
          const reason = new Error('stop');
          try {
            // Act
            const calling = call(entry, AbortSignal.abort(reason));

            // Assert
            await assert.rejects(calling, reason);
            assert.equal(await entry.getPassword(), undefined);
          } finally {
            await entry.deleteCredential();
          }
        },
      ),
  );

  void test.each(
    [
      { method: 'getPassword', call: 'getPassword()' },
      { method: 'setPassword', call: "setPassword('value')" },
      { method: 'deleteCredential', call: 'deleteCredential()' },
    ],
    ({ method, call }) =>
      test(
        `${method} rejects with KeyringUnavailableError, which names the item and holds the binding's error, when no Secret Service can be reached; it never falls back to another store`,
        linuxOnly,
        async () => {
          // Arrange
          const source = `
            import { Entry, KeyringUnavailableError } from ${JSON.stringify(indexUrl.href)};
            try {
              await new Entry('zukhruf-keyring-test.unreachable', 'account').${call};
              process.stdout.write(JSON.stringify({ resolved: true }));
            } catch (error) {
              process.stdout.write(JSON.stringify({
                unavailable: error instanceof KeyringUnavailableError,
                service: error.service,
                account: error.account,
                cause: error.cause instanceof Error && error.cause.message.startsWith('Platform failure'),
              }));
            }
          `;

          // Act
          const run = await new NodeCommand(source, {
            env: noBus,
            clock: globalThis,
          }).run();

          // Assert
          const result: unknown = JSON.parse(run.stdout);
          assert.deepEqual(
            { exitCode: run.exitCode, result },
            {
              exitCode: 0,
              result: {
                unavailable: true,
                service: 'zukhruf-keyring-test.unreachable',
                account: 'account',
                cause: true,
              },
            },
          );
        },
      ),
  );
});

describe('the keyring command', () => {
  test(
    'get prints the value and a newline, and exits with 0',
    needsStore,
    async () => {
      // Arrange
      const service = throwawayService();
      const entry = new Entry(service, 'account');
      try {
        await entry.setPassword('the value');

        // Act
        const run = await keyring(['get', service, 'account']).run();

        // Assert
        assert.deepEqual(
          { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr },
          { exitCode: 0, stdout: 'the value\n', stderr: '' },
        );
      } finally {
        await entry.deleteCredential();
      }
    },
  );

  test(
    'get exits with 1 and writes nothing when no item exists',
    needsStore,
    async () => {
      // Arrange
      const service = throwawayService();

      // Act
      const run = await keyring(['get', service, 'account']).run();

      // Assert
      assert.deepEqual(
        { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr },
        { exitCode: 1, stdout: '', stderr: '' },
      );
    },
  );

  void test.each(
    [
      { input: 'value', stored: 'value' },
      { input: 'value\n', stored: 'value' },
      { input: 'value\n\n', stored: 'value\n' },
    ],
    ({ input, stored }) =>
      test(
        `set stores ${JSON.stringify(stored)} from the stdin ${JSON.stringify(input)}: one trailing newline goes`,
        needsStore,
        async () => {
          // Arrange
          const service = throwawayService();
          const entry = new Entry(service, 'account');
          try {
            // Act
            const run = await keyring(['set', service, 'account']).run({
              input,
            });

            // Assert
            assert.deepEqual(
              { exitCode: run.exitCode, stored: await entry.getPassword() },
              { exitCode: 0, stored },
            );
          } finally {
            await entry.deleteCredential();
          }
        },
      ),
  );

  test(
    'set refuses a value in its arguments with exit 64 and stores nothing, so a value never shows in the process list',
    needsStore,
    async () => {
      // Arrange
      const service = throwawayService();
      const entry = new Entry(service, 'account');
      try {
        // Act
        const run = await keyring(['set', service, 'account', 'secret']).run({
          input: 'secret',
        });

        // Assert
        assert.deepEqual(
          { exitCode: run.exitCode, stored: await entry.getPassword() },
          { exitCode: 64, stored: undefined },
        );
      } finally {
        await entry.deleteCredential();
      }
    },
  );

  test(
    'del exits with 0 when it deleted the item, then with 1',
    needsStore,
    async () => {
      // Arrange
      const service = throwawayService();
      const entry = new Entry(service, 'account');
      try {
        await entry.setPassword('value');

        // Act
        const first = await keyring(['del', service, 'account']).run();
        const second = await keyring(['del', service, 'account']).run();

        // Assert
        assert.deepEqual(
          {
            first: first.exitCode,
            second: second.exitCode,
            stored: await entry.getPassword(),
          },
          { first: 0, second: 1, stored: undefined },
        );
      } finally {
        await entry.deleteCredential();
      }
    },
  );

  void test.each(
    [
      ['get'],
      ['set'],
      ['del'],
      ['frob'],
      ['get', 'service'],
      ['--unknown', 'get', 'service', 'account'],
    ],
    (args) =>
      test(`${JSON.stringify(args)} prints the usage on stderr and exits with 64`, async () => {
        // Act
        const run = await keyring(args).run({ input: '' });

        // Assert
        assert.deepEqual(
          {
            exitCode: run.exitCode,
            stdout: run.stdout,
            usage: run.stderr.startsWith('Usage:'),
          },
          { exitCode: 64, stdout: '', usage: true },
        );
      }),
  );

  void test.each(['get', 'set', 'del'], (verb) =>
    test(
      `${verb} exits with 2 when no Secret Service can be reached`,
      linuxOnly,
      async () => {
        // Act
        const run = await keyring(
          [verb, 'zukhruf-keyring-test.unreachable', 'account'],
          noBus,
        ).run({
          input: 'value',
        });

        // Assert
        assert.deepEqual(
          { exitCode: run.exitCode, stdout: run.stdout },
          { exitCode: 2, stdout: '' },
        );
      },
    ),
  );
});
