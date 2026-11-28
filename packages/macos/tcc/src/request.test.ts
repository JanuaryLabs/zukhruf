import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';

import { Camera, Contacts, SpeechRecognition } from './index.ts';

const index = fileURLToPath(new URL('./index.ts', import.meta.url));

describe('a request', () => {
  void test.each(
    [new Camera(), new Contacts(), new SpeechRecognition()],
    (service) =>
      test(`of ${service.constructor.name} with an aborted signal rejects with its reason and asks nothing`, async () => {
        // Arrange
        const controller = new AbortController();
        const reason = new Error('the caller stopped');
        controller.abort(reason);

        // Act and assert
        await assert.rejects(
          service.request({ signal: controller.signal }),
          (error) => error === reason,
        );
      }),
  );

  test('with an aborted signal starts no osascript', async () => {
    // Arrange: Node writes each spawn of child_process to stderr under
    // NODE_DEBUG=child_process, and @zukhruf/process spawns through it.
    const program = `import { Camera } from ${JSON.stringify(index)};
await new Camera().request({ signal: AbortSignal.abort() }).catch(() => {});`;

    // Act
    const node = await new Command(
      process.execPath,
      ['--input-type=module', '--eval', program],
      {
        env: { ...process.env, NODE_DEBUG: 'child_process' },
        clock: globalThis,
      },
    ).run();
    if (node.exitCode !== 0) throw new ExitError('node', node);

    // Assert
    assert.doesNotMatch(node.stderr, /CHILD_PROCESS \d+: spawn/);
  });

  test('rejects with the reason when its signal aborts during the request', async () => {
    // Arrange
    const controller = new AbortController();
    const reason = new Error('the caller stopped');

    // Act: the signal goes to the run of osascript, which @zukhruf/process
    // stops at the abort (its own abort tests prove the stop).
    const pending = new Camera().request({ signal: controller.signal });
    controller.abort(reason);

    // Assert
    await assert.rejects(pending, (error) => error === reason);
  });
});
