import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { NetworkDirectoryError, TemporaryFiles } from '@zukhruf/fs';

import {
  type Statfs,
  mountAs,
  onLinux,
  onStatfs,
  within,
} from '../../testing/network-mount.ts';
import type { ClientConnector } from '../remote/protocol.ts';
import { LocalDirectoryConnector } from './local-directory-connector.ts';

/** A connector that only counts how often it is asked to connect, and never connects. */
function countingConnector() {
  const counted = { connects: 0 };
  const connector: ClientConnector = {
    async connect() {
      counted.connects++;
      return undefined;
    },
  };
  return { connector, counted };
}

/**
 * A statfs that reports `type` for `directory` and everything inside it, and
 * holds each such answer until `release`, as a slow mount would.
 */
function slowMount(directory: string, type: bigint) {
  const asked = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const mounted = mountAs(directory, type);
  const slow: Statfs = async (...args) => {
    const stats = await mounted(...args);
    if (within(directory, String(args[0]))) {
      asked.resolve();
      await released.promise;
    }
    return stats;
  };
  return {
    statfs: slow,
    asked: asked.promise,
    release: () => released.resolve(),
    [Symbol.dispose]() {
      released.resolve();
    },
  };
}

describe('LocalDirectoryConnector', () => {
  test(
    'a connect whose signal already aborted rejects with its reason, without judging the directory',
    onLinux,
    async () => {
      // Arrange: the directory looks like a network mount.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      using mount = slowMount(directory.path, 0x6969n);
      mount.release();
      const { connector: inner, counted } = countingConnector();
      const connector = new LocalDirectoryConnector(directory.path, inner);
      const reason = new Error('The store closed');

      // Act
      const connecting = onStatfs(mount.statfs, () =>
        connector.connect(AbortSignal.abort(reason)),
      );

      // Assert
      await assert.rejects(connecting, (error) => error === reason);
      assert.equal(counted.connects, 0);
    },
  );

  test(
    'a connect aborted while it judges the directory never reaches the connector it wraps',
    onLinux,
    async () => {
      // Arrange: the judgement of a local directory is slow to arrive.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      using mount = slowMount(directory.path, 0xef53n);
      const { connector: inner, counted } = countingConnector();
      const connector = new LocalDirectoryConnector(directory.path, inner);
      const abort = new AbortController();
      const connecting = onStatfs(mount.statfs, () =>
        connector.connect(abort.signal),
      );
      await mount.asked;

      // Act: the store closes while the directory is judged.
      const reason = new Error('The store closed');
      abort.abort(reason);
      mount.release();

      // Assert
      await assert.rejects(connecting, (error) => error === reason);
      assert.equal(counted.connects, 0);
    },
  );

  test(
    'a directory on a network file system is refused before the wrapped connector is asked',
    onLinux,
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      using mount = slowMount(directory.path, 0x6969n);
      mount.release();
      const { connector: inner, counted } = countingConnector();
      const connector = new LocalDirectoryConnector(directory.path, inner);

      // Act
      const connecting = onStatfs(mount.statfs, () =>
        connector.connect(new AbortController().signal),
      );

      // Assert
      await assert.rejects(connecting, NetworkDirectoryError);
      assert.equal(counted.connects, 0);
    },
  );
});
