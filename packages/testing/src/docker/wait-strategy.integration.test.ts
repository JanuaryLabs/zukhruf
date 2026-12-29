import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DockerTestbed, forLogMessage } from './index.ts';

const image = 'alpine:latest';

test('logs that end before the line reject with how many of the lines came', async (t) => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  await using container = await testbed.start({
    Image: image,
    Cmd: ['sh', '-c', 'echo ready; echo done'],
  });
  await container.wait({ condition: 'not-running', signal: t.signal });

  // Act, Assert
  await assert.rejects(
    forLogMessage('ready', { times: 2 })({ container }, t.signal),
    /1 of 2 lines/,
  );
});

test('a line of more than 16 KiB that the engine sends as two frames, with a line of stderr between them, matches', async (t) => {
  // Arrange: the log driver sends the first 16 KiB of a line that has no end
  // yet as a partial message, so "rea" ends one frame and "dy" starts another.
  const testbed = new DockerTestbed({ environment: process.env });
  await using container = await testbed.start({
    Image: image,
    Cmd: [
      'sh',
      '-c',
      "head -c 16381 /dev/zero | tr '\\0' a; printf rea; sleep 0.3; echo x >&2; sleep 0.3; echo dy",
    ],
  });
  await container.wait({ condition: 'not-running', signal: t.signal });

  // Act, Assert
  await forLogMessage('ready')({ container }, t.signal);
});

test('the lines of an earlier run of a restarted container do not count', async (t) => {
  // Arrange: the first run prints the line, and the second run does not.
  const testbed = new DockerTestbed({ environment: process.env });
  await using container = await testbed.start({
    Image: image,
    Cmd: [
      'sh',
      '-c',
      'if [ -f /started ]; then echo again; else touch /started; echo ready; fi',
    ],
  });
  await container.wait({ condition: 'not-running', signal: t.signal });
  await container.start();
  await container.wait({ condition: 'not-running', signal: t.signal });

  // Act, Assert
  await assert.rejects(
    forLogMessage('ready')({ container }, t.signal),
    /0 of 1 lines/,
  );
});
