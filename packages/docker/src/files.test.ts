import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { packTar } from 'modern-tar';

import { TemporaryFiles } from '@zukhruf/fs';

import {
  type Container,
  ContainerNotFoundError,
  DockerEngineError,
  NotAFileError,
  PathNotFoundError,
  ReadOnlyPathError,
} from './index.ts';
import { IMAGE, connect, containerBody } from './testing/engine.ts';
import { fakeEngine } from './testing/fake-engine.ts';
import { ENTRY, runScenario } from './testing/scenario.ts';

/** The output of a command in the container; it fails the test on a non-zero exit code. */
async function shell(container: Container, script: string): Promise<string> {
  const result = await container.exec({ Cmd: ['sh', '-c', script] });
  assert.equal(result.exitCode, 0, result.output);
  return result.stdout;
}

describe('the files of a container', () => {
  test('binary data with a trailing newline comes back byte for byte through writeFiles() and readFile()', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    // Not started: the files move without a process in the container.
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    const data = new Uint8Array([
      ...Array.from({ length: 256 }, (_, byte) => byte),
      0x0a,
    ]);

    // Act
    await container.writeFiles([{ path: '/tmp/blob.bin', data }]);
    const read = await container.readFile('/tmp/blob.bin');

    // Assert
    assert.deepEqual(new Uint8Array(read), data);
  });

  test('a written entry has its mode, and belongs to its uid and gid, or to root when it has none', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();

    // Act
    await container.writeFiles([
      {
        path: '/opt/kit/run.sh',
        data: '#!/bin/sh\n',
        mode: 0o750,
        uid: 1234,
        gid: 4321,
      },
      {
        path: '/opt/kit/private',
        directory: true,
        mode: 0o700,
        uid: 99,
        gid: 98,
      },
      { path: '/opt/kit/plain.txt', data: 'plain' },
    ]);

    // Assert
    assert.equal(
      await shell(
        container,
        "stat -c '%a %u %g' /opt/kit/run.sh /opt/kit/private /opt/kit/plain.txt",
      ),
      '750 1234 4321\n700 99 98\n644 0 0\n',
    );
  });

  test('stat() gives the path stat of a file, and undefined for a missing path and for a missing container', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
    await container.writeFiles([
      { path: '/srv/run.sh', data: '#!/bin/sh\n', mode: 0o755 },
    ]);

    // Act
    const stat = await container.stat('/srv/run.sh');
    const missing = await container.stat('/srv/missing.txt');
    await container.remove({ force: true });
    const gone = await container.stat('/srv/run.sh');

    // Assert
    assert.deepEqual(
      { ...stat, mtime: typeof stat?.mtime },
      {
        name: 'run.sh',
        size: 10,
        mode: 0o755,
        mtime: 'string',
        linkTarget: '',
      },
    );
    assert.equal(missing, undefined);
    assert.equal(gone, undefined);
  });

  test('readFile() of a missing path is a PathNotFoundError, of a directory or a symlink a NotAFileError of that kind, and of a missing container a ContainerNotFoundError', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();

    // Act
    const missing = container.readFile('/etc/missing.conf');
    const directory = container.readFile('/etc');
    const symlink = container.readFile('/bin/sh');
    await Promise.allSettled([missing, directory, symlink]);
    await container.remove({ force: true });
    const gone = container.readFile('/etc/hostname');
    await Promise.allSettled([gone]);

    // Assert
    await assert.rejects(missing, (error) => {
      assert.ok(error instanceof PathNotFoundError);
      assert.equal(error.container, container.id);
      assert.equal(error.path, '/etc/missing.conf');
      assert.deepEqual(error.request, {
        method: 'GET',
        path: `/containers/${container.id}/archive`,
      });
      return true;
    });
    await assert.rejects(directory, (error) => {
      assert.ok(error instanceof NotAFileError);
      assert.equal(error.kind, 'directory');
      assert.equal(error.path, '/etc');
      assert.equal(error.request.path, `/containers/${container.id}/archive`);
      return true;
    });
    await assert.rejects(symlink, (error) => {
      assert.ok(error instanceof NotAFileError);
      assert.equal(error.kind, 'symlink');
      return true;
    });
    await assert.rejects(gone, ContainerNotFoundError);
  });

  test('readFile() gives the bytes of the file in a process that replaced the global Response with a class whose bytes() fails', async (t) => {
    // Arrange: a web framework replaces the global of its whole process, so the read runs in its own.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const archive = await packTar([
      {
        header: { name: 'run.sh', type: 'file', size: 10 },
        body: '#!/bin/sh\n',
      },
    ]);
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url === '/v1.51/containers/c1/json') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ Id: 'c1' }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/x-tar' });
        response.end(archive);
      },
    });

    // Act
    const result = await runScenario(
      `import { Docker } from ${JSON.stringify(ENTRY)};
globalThis.Response = class extends Response {
  bytes() {
    throw new TypeError('Illegal invocation');
  }
};
await using docker = await Docker.connect({ clock: globalThis, host: ${JSON.stringify(engine.host)} });
const container = await docker.containers.find('c1');
process.stdout.write(await container.readFile('/run.sh'));`,
      { HOME: scratch.path },
      t.signal,
    );

    // Assert
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, '#!/bin/sh\n');
  });

  test('with a read-only root filesystem, writeFiles() into a writable volume at /data works, and into /etc is a ReadOnlyPathError', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal, {
        HostConfig: {
          ReadonlyRootfs: true,
          Mounts: [{ Type: 'volume', Target: '/data' }],
        },
      }),
    );
    await container.start();

    // Act
    await container.writeFiles([
      { path: '/data/notes/today.txt', data: 'kept\n' },
    ]);
    const refused = container.writeFiles([
      { path: '/etc/app.conf', data: 'x' },
    ]);

    // Assert
    assert.equal(
      new TextDecoder().decode(
        await container.readFile('/data/notes/today.txt'),
      ),
      'kept\n',
    );
    await assert.rejects(refused, (error) => {
      assert.ok(error instanceof ReadOnlyPathError);
      assert.equal(error.container, container.id);
      assert.equal(error.path, '/etc');
      assert.deepEqual(error.request, {
        method: 'PUT',
        path: `/containers/${container.id}/archive`,
      });
      return true;
    });
  });

  test('writeFiles() into a read-only mount of a container with a writable root filesystem is a ReadOnlyPathError', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal, {
        HostConfig: {
          Mounts: [
            // An image mount is read-only. An engine at API 1.51 refuses a read-only anonymous volume.
            { Type: 'image', Source: IMAGE, Target: '/ro' },
          ],
        },
      }),
    );
    await container.start();

    // Act
    const refused = container.writeFiles([{ path: '/ro/app.conf', data: 'x' }]);

    // Assert
    await assert.rejects(refused, (error) => {
      assert.ok(error instanceof ReadOnlyPathError);
      assert.equal(error.path, '/ro');
      return true;
    });
  });

  test('writeFiles() with copyUIDGID gives each entry and each directory it creates to the user of the container, and an existing directory keeps its owner', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal, { User: 'guest' }),
    );
    await container.start();

    // Act
    await container.writeFiles(
      [
        { path: '/srv/app/one/a.txt', data: 'a' },
        { path: '/srv/app/two/b.txt', data: 'b' },
      ],
      { copyUIDGID: true },
    );

    // Assert
    assert.equal(
      await shell(
        container,
        "stat -c '%n %u %g' /srv /srv/app /srv/app/one /srv/app/one/a.txt /srv/app/two /srv/app/two/b.txt",
      ),
      [
        '/srv 0 0',
        '/srv/app 405 100',
        '/srv/app/one 405 100',
        '/srv/app/one/a.txt 405 100',
        '/srv/app/two 405 100',
        '/srv/app/two/b.txt 405 100',
        '',
      ].join('\n'),
    );
  });

  test('writeFiles() of a file onto a directory rejects, and the tree of the directory stays', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
    await container.writeFiles([
      { path: '/workspace/dir/keep.txt', data: 'keep\n' },
    ]);

    // Act
    const refused = container.writeFiles([
      { path: '/workspace/dir', data: 'not a directory\n' },
    ]);

    // Assert
    await assert.rejects(refused, (error) => {
      assert.ok(error instanceof DockerEngineError);
      assert.match(error.message, /^cannot overwrite directory /);
      return true;
    });
    assert.equal(
      new TextDecoder().decode(
        await container.readFile('/workspace/dir/keep.txt'),
      ),
      'keep\n',
    );
  });
});
