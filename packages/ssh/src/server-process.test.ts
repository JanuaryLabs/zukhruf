import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

const channelClosed = 'Error: ssh: the channel is closed';

void test.each(
  [
    {
      way: 'close-with-exec',
      name: 'closes the channel in the segment of its exec leaves an exit() that resolves, because no output was left to take',
      outcome: { stdin: 0, exit: 'done' },
    },
    {
      way: 'data-and-close-with-exec',
      name: 'sends data and closes the channel in the segment of its exec leaves that data in stdin and does not end the server process',
      outcome: { stdin: 10, exit: 'done' },
    },
    {
      way: 'connection-lost-before-accept',
      name: 'sends data and closes the connection before the server accepts its exec leaves that data in stdin and does not end the server process',
      outcome: { stdin: 10, exit: 'done' },
    },
    {
      way: 'close-before-a-write-to-stderr-goes-out',
      name: 'closes the channel in the turn of a write to stderr fails that write and exit(), and does not end the server process',
      outcome: { stdout: 'done', stderr: channelClosed, exit: channelClosed },
    },
  ],
  ({ way, name, outcome }) =>
    test(`a client that ${name}`, async () => {
      // Arrange
      const server = new Command(
        process.execPath,
        [
          '--unhandled-rejections=strict',
          fileURLToPath(new URL('testing/leaving-client.ts', import.meta.url)),
          way,
        ],
        { env: process.env, clock: globalThis },
      );

      // Act
      const { exitCode, stdout, stderr } = await server.run();

      // Assert
      assert.equal(exitCode, 0, stderr);
      assert.deepEqual(JSON.parse(stdout), outcome);
    }),
);
