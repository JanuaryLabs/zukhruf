import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { describe } from 'node:test';

import { test } from '@zukhruf/parameterized-test';

import { assertLocalDirectory } from './local-directory.ts';
import { NetworkDirectoryError } from './network-directory-error.ts';
import { TemporaryFiles } from './temporary-files.ts';
import { type Fake, interpose } from './testing/interpose.ts';

/** The `f_type` that Linux's statfs reports for each network file system, from the kernel's and Lustre's headers. */
const networkFileSystems = [
  ['NFS', 0x6969n],
  ['SMB', 0x517bn],
  ['CIFS', 0xff534d42n],
  ['SMB2', 0xfe534d42n],
  ['Ceph', 0x00c36400n],
  ['AFS', 0x5346414fn],
  ['kAFS', 0x6b414653n],
  ['Coda', 0x73757245n],
  ['NCP', 0x564cn],
  ['OCFS2', 0x7461636fn],
  ['GFS2', 0x01161970n],
  ['Lustre', 0x0bd00bd0n],
  ['9p', 0x01021997n],
] as const;

const {
  real: { statfs: realStatfs },
  fakes: mounts,
} = interpose('statfs');

type Statfs = Fake<'statfs'>;

/** Whether `path` is `directory` itself or lies inside it. */
const within = (directory: string, path: string) =>
  path === directory || path.startsWith(directory + sep);

/**
 * A statfs that reports `type` for `directory` and everything inside it, as a
 * mount of that file system would. Every other path gets the real answer.
 * One of three copies, with the tests of @zukhruf/mutex and @zukhruf/election.
 * The election ledger records them (packages/election/docs/copied-code.md).
 */
const mountAs =
  (directory: string, type: bigint): Statfs =>
  async (...args) => {
    const stats = await realStatfs(...args);
    return within(directory, String(args[0]))
      ? Object.assign(stats, { type })
      : stats;
  };

/** A statfs that fails with `code` for `directory` and everything inside it, as a broken mount would. */
const failStatfs =
  (directory: string, code: string): Statfs =>
  async (...args) => {
    if (within(directory, String(args[0]))) {
      throw Object.assign(new Error(`${code}: statfs failed`), {
        code,
        syscall: 'statfs',
      });
    }
    return realStatfs(...args);
  };

const onLinux = {
  skip:
    process.platform === 'linux'
      ? false
      : 'Only Linux statfs reports a stable file system type',
};

describe('A network directory', () => {
  void test.each(networkFileSystems, ([fileSystem, type]) =>
    test(
      `a directory on ${fileSystem} is refused with the directory and its file system`,
      { ...onLinux },
      async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-fs-',
        );

        // Act
        const checking = mounts.run(
          { statfs: mountAs(directory.path, type) },
          () => assertLocalDirectory(directory.path),
        );

        // Assert
        await assert.rejects(checking, (error) => {
          assert.ok(error instanceof NetworkDirectoryError);
          assert.equal(error.directory, directory.path);
          assert.equal(error.fileSystem, fileSystem);
          return true;
        });
      },
    ),
  );

  void test.each(
    [
      ['CIFS', 0xff534d42n],
      ['SMB2', 0xfe534d42n],
    ] as const,
    ([fileSystem, type]) =>
      test(
        `a ${fileSystem} type that statfs reports sign-extended is still refused`,
        { ...onLinux },
        async () => {
          // Arrange: f_type is a signed long, so libuv hands over a magic with its high bit set as 64 sign-extended bits.
          await using directory = await new TemporaryFiles().directory(
            'zukhruf-fs-',
          );

          // Act
          const checking = mounts.run(
            { statfs: mountAs(directory.path, 0xffff_ffff_0000_0000n | type) },
            () => assertLocalDirectory(directory.path),
          );

          // Assert
          await assert.rejects(checking, { fileSystem });
        },
      ),
  );

  test(
    'a CIFS type read as a negative number is still refused',
    { ...onLinux },
    async () => {
      // Arrange: CIFS's magic has its high bit set, so a signed f_type extends its sign.
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );

      // Act
      const checking = mounts.run(
        { statfs: mountAs(directory.path, 0xff534d42n - 2n ** 32n) },
        () => assertLocalDirectory(directory.path),
      );

      // Assert
      await assert.rejects(checking, (error) => {
        assert.ok(
          error instanceof NetworkDirectoryError,
          `A sign-extended CIFS type must be refused, got ${String(error)}`,
        );
        assert.equal(error.fileSystem, 'CIFS');
        return true;
      });
    },
  );

  void test.each(
    [
      ['ext4', 0xef53n],
      ['a FUSE mount', 0x65735546n],
    ] as const,
    ([name, type]) =>
      test(
        `a directory on ${name} counts as local`,
        { ...onLinux },
        async () => {
          // Arrange
          await using directory = await new TemporaryFiles().directory(
            'zukhruf-fs-',
          );

          // Act
          const checking = mounts.run(
            { statfs: mountAs(directory.path, type) },
            () => assertLocalDirectory(directory.path),
          );

          // Assert: a refusal rejects here and fails the test.
          await checking;
        },
      ),
  );

  test(
    'a directory that does not exist yet is judged by its nearest parent, and is not created',
    { ...onLinux },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const notYet = join(directory.path, 'not', 'yet');

      // Act
      const checking = mounts.run(
        { statfs: mountAs(directory.path, 0x6969n) },
        () => assertLocalDirectory(notYet),
      );

      // Assert
      await assert.rejects(checking, NetworkDirectoryError);
      assert.deepEqual(await readdir(directory.path), []);
    },
  );

  test(
    'a statfs that fails tells nothing, so the directory is not refused',
    { ...onLinux },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );

      // Act
      const checking = mounts.run(
        { statfs: failStatfs(directory.path, 'EIO') },
        () => assertLocalDirectory(directory.path),
      );

      // Assert: a refusal rejects here and fails the test.
      await checking;
    },
  );

  test(
    'a statfs that failed once is not remembered, so a later check can still refuse the directory',
    { ...onLinux },
    async () => {
      // Arrange: the first check cannot read the file system, then the mount answers as NFS.
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      await mounts.run({ statfs: failStatfs(directory.path, 'EIO') }, () =>
        assertLocalDirectory(directory.path),
      );

      // Act
      const checking = mounts.run(
        { statfs: mountAs(directory.path, 0x6969n) },
        () => assertLocalDirectory(directory.path),
      );

      // Assert
      await assert.rejects(checking, NetworkDirectoryError);
    },
  );

  test(
    'a directory that passed the check is not judged again',
    { ...onLinux },
    async () => {
      // Arrange: the first check finds a local file system.
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      await assertLocalDirectory(directory.path);
      const nfs = { statfs: mountAs(directory.path, 0x6969n) };

      // Act: the same directory would now look like a network mount.
      const checking = mounts.run(nfs, () =>
        assertLocalDirectory(directory.path),
      );

      // Assert: the judged directory is not asked again, though the mount is live for a directory not yet judged.
      await checking;
      await assert.rejects(
        mounts.run(nfs, () =>
          assertLocalDirectory(join(directory.path, 'sibling')),
        ),
        NetworkDirectoryError,
      );
    },
  );

  test(
    'macOS never refuses a directory by its statfs number',
    {
      skip:
        process.platform === 'darwin'
          ? false
          : 'Only macOS numbers its file systems as they load',
    },
    async () => {
      // Arrange: a local directory whose number matches NFS on Linux.
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );

      // Act
      const checking = mounts.run(
        { statfs: mountAs(directory.path, 0x6969n) },
        () => assertLocalDirectory(directory.path),
      );

      // Assert: a refusal rejects here and fails the test.
      await checking;
    },
  );

  void test.each(
    [
      String.raw`\\server\share\locks`,
      String.raw`\\?\UNC\server\share\locks`,
      String.raw`\\.\UNC\server\share\locks`,
      '//server/share/locks',
    ],
    (share) =>
      test(
        `Windows refuses the network share ${share}`,
        {
          skip:
            process.platform === 'win32'
              ? false
              : 'UNC paths exist only on Windows',
        },
        async () => {
          // Act: the check judges the path itself, so the share need not exist.
          const checking = assertLocalDirectory(share);

          // Assert
          await assert.rejects(checking, NetworkDirectoryError);
        },
      ),
  );

  test(
    'Windows keeps working in a local directory named with the \\\\?\\ prefix',
    {
      skip:
        process.platform === 'win32'
          ? false
          : 'The prefix exists only on Windows',
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );

      // Act
      const checking = assertLocalDirectory('\\\\?\\' + directory.path);

      // Assert: a refusal rejects here and fails the test.
      await checking;
    },
  );
});
