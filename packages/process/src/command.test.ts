import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Command, StartError } from './index.ts';

test('a command with an empty file throws a TypeError at the call', () => {
  // Arrange
  const options = { env: { PATH: '/usr/bin' }, clock: globalThis };

  // Act
  const create = () => new Command('', [], options);

  // Assert
  assert.throws(create, {
    name: 'TypeError',
    message:
      'The file of a command is an empty string: give the name or the path of a program',
  });
});

test('a run of a file that does not exist rejects with StartError, whose cause is ENOENT', async () => {
  // Arrange
  const command = new Command('/nonexistent/zukhruf-process-tool', [], {
    env: {},
    clock: globalThis,
  });

  // Act
  const run = command.run();

  // Assert
  await assert.rejects(run, (error) => {
    assert.ok(error instanceof StartError);
    assert.equal(Reflect.get(Object(error.cause), 'code'), 'ENOENT');
    return true;
  });
});
