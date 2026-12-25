import assert from 'node:assert/strict';
import { pipeline } from 'node:stream';
import { describe, test } from 'node:test';

import { packTar } from 'modern-tar';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import {
  type Container,
  ContainerNotFoundError,
  type ContainerUserFile,
  Docker,
  DockerEngineError,
  DockerError,
  NotAFileError,
  PathNotFoundError,
  ReadOnlyPathError,
} from './index.ts';
import {
  IMAGE,
  TEST_LABEL,
  connect,
  heldRun,
  removeLabeled,
} from './testing/engine.ts';
import { fakeEngine } from './testing/fake-engine.ts';
import { ENTRY, runScenario } from './testing/scenario.ts';

/** The output of a command in the container; it fails the test on a non-zero exit code. */
async function shell(container: Container, script: string): Promise<string> {
  const result = await container.exec({ Cmd: ['sh', '-c', script] });
  assert.equal(result.exitCode, 0, result.output);
  return result.stdout;
}

/** The names in a tar stream, as the tar program of this machine lists them. */
async function tarNames(
  archive: ReadableStream<Uint8Array>,
): Promise<string[]> {
  const listed = await new Command('tar', ['-tf', '-'], {
    env: process.env,
    clock: globalThis,
  }).run({ input: await new Response(archive).bytes() });
  assert.equal(listed.exitCode, 0, listed.stderr);
  return listed.stdout
    .split('\n')
    .filter(Boolean)
    .map((name) => name.replace(/\/$/, ''))
    .toSorted();
}

describe('the files of a container', () => {
  test('binary data with a trailing newline comes back byte for byte through writeFiles() and readFile()', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
      const data = new Uint8Array([
        ...Array.from({ length: 256 }, (_, byte) => byte),
        0x0a,
      ]);

      // Act
      await container.writeFiles([{ path: '/tmp/blob.bin', data }]);
      const read = await container.readFile('/tmp/blob.bin');

      // Assert
      assert.deepEqual(new Uint8Array(read), data);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('files written into a created container that never started are there after start(), with the parent directories that they imply', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });

      // Act
      await container.writeFiles([
        { path: '/srv/app/conf/settings.txt', data: 'mode=fast\n' },
        { path: '/srv/app/cache', directory: true },
      ]);
      await container.start();

      // Assert
      assert.equal(
        new TextDecoder().decode(
          await container.readFile('/srv/app/conf/settings.txt'),
        ),
        'mode=fast\n',
      );
      assert.equal(
        await shell(
          container,
          "cat /srv/app/conf/settings.txt; stat -c '%F' /srv/app /srv/app/conf /srv/app/cache",
        ),
        'mode=fast\ndirectory\ndirectory\ndirectory\n',
      );
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a path longer than 100 characters and one longer than 255 go in through writeFiles() and come back through readFile() and getArchive()', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
      await container.start();
      const long = `/tmp/deep/${'a'.repeat(60)}/${'b'.repeat(60)}.txt`;
      const longer = `/tmp/deep/${Array.from({ length: 6 }, (_, index) => String(index).repeat(50)).join('/')}/${'c'.repeat(40)}.txt`;
      assert.ok(long.length > 100);
      assert.ok(longer.length > 255);

      // Act
      await container.writeFiles([
        { path: long, data: 'long\n' },
        { path: longer, data: 'longer\n' },
      ]);
      const names = await tarNames(await container.getArchive('/tmp/deep'));

      // Assert
      const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
      assert.equal(decode(await container.readFile(long)), 'long\n');
      assert.equal(decode(await container.readFile(longer)), 'longer\n');
      assert.equal(await shell(container, `cat '${longer}'`), 'longer\n');
      assert.ok(names.includes(long.slice('/tmp/'.length)), names.join('\n'));
      assert.ok(names.includes(longer.slice('/tmp/'.length)), names.join('\n'));
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a written entry has its mode, and belongs to its uid and gid, or to root when it has none', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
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
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a written entry has the time of the write as its mtime', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
      await container.start();
      const before = Math.floor(Date.now() / 1000);

      // Act
      await container.writeFiles([
        { path: '/opt/stamp/file.txt', data: 'x' },
        { path: '/opt/stamp/dir', directory: true },
      ]);
      const after = Math.ceil(Date.now() / 1000);

      // Assert
      const mtimes = (
        await shell(
          container,
          "stat -c '%Y' /opt/stamp/file.txt /opt/stamp/dir",
        )
      )
        .trim()
        .split('\n')
        .map(Number);
      assert.deepEqual(
        mtimes.map((mtime) => mtime >= before && mtime <= after),
        [true, true],
        `${mtimes.join(' or ')} is not in ${before}..${after}`,
      );
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('an empty file goes in through writeFiles() and comes back through readFile() with no bytes', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
      await container.start();

      // Act
      await container.writeFiles([
        { path: '/tmp/empty.txt', data: '' },
        { path: '/tmp/after.txt', data: 'after' },
      ]);
      const read = await container.readFile('/tmp/empty.txt');

      // Assert
      assert.equal(read.byteLength, 0);
      assert.equal(
        await shell(
          container,
          "stat -c '%F %s' /tmp/empty.txt; cat /tmp/after.txt",
        ),
        'regular empty file 0\nafter',
      );
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('stat() gives the path stat of a file, and undefined for a missing path and for a missing container', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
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
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a stat() miss sends one request, for a missing path and for a missing container', async () => {
    // Arrange: the engine answers HEAD of the archive with 404 in both cases.
    // The inspect of c1 finds it, so its miss is a missing path; c2 is
    // removed after find(), so its miss is a missing container.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const inspects = new Map<string, number>();
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const inspected = /^\/v1\.51\/containers\/(c[12])\/json$/.exec(
          request.url ?? '',
        )?.[1];
        const seen =
          inspected === undefined ? 0 : (inspects.get(inspected) ?? 0);
        if (inspected !== undefined) inspects.set(inspected, seen + 1);
        if (inspected === 'c1' || (inspected === 'c2' && seen === 0)) {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ Id: inspected }));
          return;
        }
        response.writeHead(404);
        response.end();
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const present = await docker.containers.find('c1');
    const removed = await docker.containers.find('c2');
    assert.ok(present);
    assert.ok(removed);
    const found = engine.paths.length;

    // Act
    const missingPath = await present.stat('/srv/missing.txt');
    const missingContainer = await removed.stat('/srv/run.sh');

    // Assert
    assert.equal(missingPath, undefined);
    assert.equal(missingContainer, undefined);
    assert.deepEqual(engine.paths.slice(found), [
      '/v1.51/containers/c1/archive?path=%2Fsrv%2Fmissing.txt',
      '/v1.51/containers/c2/archive?path=%2Fsrv%2Frun.sh',
    ]);
  });

  test('stat() of a 500 rejects with a DockerEngineError of that status', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url === '/v1.51/containers/c1/json') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ Id: 'c1' }));
          return;
        }
        response.writeHead(500);
        response.end();
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const statting = container.stat('/srv/run.sh');

    // Assert
    await assert.rejects(statting, (error: unknown) => {
      assert.ok(error instanceof DockerEngineError, String(error));
      assert.ok(!(error instanceof ContainerNotFoundError));
      assert.equal(error.status, 500);
      assert.deepEqual(error.request, {
        method: 'HEAD',
        path: '/containers/c1/archive',
      });
      return true;
    });
  });

  test('readFile() of a missing path is a PathNotFoundError, of a directory or a symlink a NotAFileError of that kind, and of a missing container a ContainerNotFoundError', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });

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
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('readFile() of a FIFO is a NotAFileError of the kind other', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
      await container.start();
      await shell(container, 'mkfifo /tmp/pipe');

      // Act
      const reading = container.readFile('/tmp/pipe');

      // Assert
      await assert.rejects(reading, (error) => {
        assert.ok(error instanceof NotAFileError, String(error));
        assert.equal(error.kind, 'other');
        assert.equal(error.path, '/tmp/pipe');
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('readFile() of an archive with a bad header checksum, of one that ends inside an entry, and of one with no entry rejects with a DockerError that is not an engine error', async () => {
    // Arrange: the engine answers each archive request with 200 and a broken tar.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const valid = await packTar([
      {
        header: {
          name: 'run.sh',
          type: 'file',
          size: 1000,
          mtime: new Date(0),
        },
        body: new Uint8Array(1000),
      },
    ]);
    const badChecksum = valid.slice();
    badChecksum[0] = 'x'.charCodeAt(0);
    const archives = new Map<string, Uint8Array>([
      ['/checksum', badChecksum],
      ['/cut', valid.subarray(0, 512 + 100)],
      ['/empty', new Uint8Array(1024)],
    ]);
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        const url = new URL(request.url ?? '', 'http://engine');
        if (url.pathname === '/v1.51/containers/c1/json') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ Id: 'c1' }));
          return;
        }
        const archive = archives.get(url.searchParams.get('path') ?? '');
        if (
          url.pathname === '/v1.51/containers/c1/archive' &&
          archive !== undefined
        ) {
          response.writeHead(200, { 'Content-Type': 'application/x-tar' });
          response.end(archive);
          return;
        }
        response.writeHead(500);
        response.end();
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const readings = await Promise.allSettled(
      [...archives.keys()].map((path) => container.readFile(path)),
    );

    // Assert
    const refused = readings.filter(
      (reading) =>
        reading.status === 'rejected' &&
        reading.reason instanceof DockerError &&
        !(reading.reason instanceof DockerEngineError),
    );
    assert.notEqual(readings.length, 0);
    assert.deepEqual(readings, refused);
  });

  test('readFile() of a file whose name is only white space rejects with the DockerError that the archive has no entry', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const archive = await packTar([
      { header: { name: ' ', type: 'file', size: 5 }, body: 'hello' },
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
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const reading = container.readFile('/tmp/ ');

    // Assert
    await assert.rejects(
      reading,
      new DockerError(
        'The archive of /tmp/  in the container c1 has no entry.',
      ),
    );
  });

  test('readFile() of an archive that holds a directory after the file gives the bytes of the file', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const archive = await packTar([
      {
        header: { name: 'run.sh', type: 'file', size: 10 },
        body: '#!/bin/sh\n',
      },
      { header: { name: 'etc/', type: 'directory', size: 0 } },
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
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const data = await container.readFile('/run.sh');

    // Assert
    assert.equal(new TextDecoder().decode(data), '#!/bin/sh\n');
  });

  test('readFile() of a directory rejects with a NotAFileError before the engine has sent the tree', async () => {
    // Arrange: the engine sends the next part only when the connection takes it, and counts what it sent.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const archive = await packTar([
      { header: { name: 'etc/', type: 'directory', size: 0 } },
      {
        header: { name: 'etc/big', type: 'file', size: 8_000_000 },
        body: new Uint8Array(8_000_000),
      },
    ]);
    let sent = 0;
    function* parts() {
      while (sent < archive.length) {
        const part = archive.subarray(sent, sent + 16_384);
        sent += part.length;
        yield part;
      }
    }
    const answered = new Latch();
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
        // It ends with an error when the client closes the connection, which is the case under test.
        pipeline(parts(), response, () => answered.open());
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const reading = container.readFile('/etc');

    // Assert
    await assert.rejects(
      reading,
      (error) => error instanceof NotAFileError && error.kind === 'directory',
    );
    await answered.wait();
    assert.ok(
      sent < archive.length,
      `the engine sent all ${archive.length} bytes of the tree`,
    );
  });

  test('readFile() of a directory whose archive is damaged right after its header rejects with a NotAFileError', async () => {
    // Arrange: the header after the one of the directory has a bad checksum.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const archive = await packTar([
      { header: { name: 'etc/', type: 'directory', size: 0 } },
      { header: { name: 'etc/hosts', type: 'file', size: 5 }, body: 'hosts' },
    ]);
    archive[512] = 'x'.charCodeAt(0);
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
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    const reading = container.readFile('/etc');

    // Assert
    await assert.rejects(
      reading,
      (error) => error instanceof NotAFileError && error.kind === 'directory',
    );
  });

  test('the request right after readFile() goes over the connection of readFile()', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const archive = await packTar([
      {
        header: { name: 'run.sh', type: 'file', size: 10 },
        body: '#!/bin/sh\n',
      },
    ]);
    const connections: unknown[] = [];
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        connections.push(request.socket);
        if (request.url === '/v1.51/containers/c1/json') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ Id: 'c1' }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/x-tar' });
        response.end(archive);
      },
    });
    await using docker = await Docker.connect({
      clock: globalThis,
      host: engine.host,
    });
    const container = await docker.containers.find('c1');
    assert.ok(container);

    // Act
    await container.readFile('/run.sh');
    await docker.containers.find('c1');

    // Assert
    const [, reading, next] = connections;
    assert.equal(connections.length, 3);
    assert.equal(
      connections.indexOf(next),
      connections.indexOf(reading),
      'the next request opened a new connection',
    );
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

  test('readFile() rejects with the DockerError of an invalid archive in a process that replaced the global ReadableStream with a subclass', async (t) => {
    // Arrange: modern-tar tests its input against the global ReadableStream of the process.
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
      `import { Docker, DockerError } from ${JSON.stringify(ENTRY)};
globalThis.ReadableStream = class extends ReadableStream {};
await using docker = await Docker.connect({ clock: globalThis, host: ${JSON.stringify(engine.host)} });
const container = await docker.containers.find('c1');
try {
  await container.readFile('/run.sh');
  process.stdout.write('read');
} catch (error) {
  if (!(error instanceof DockerError)) throw error;
  process.stdout.write(error.message);
}`,
      { HOME: scratch.path },
      t.signal,
    );

    // Assert
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(
      result.stdout,
      'The archive of /run.sh in the container c1 is not a valid tar archive.',
    );
  });

  test('with a read-only root filesystem, writeFiles() into a writable volume at /data works, and into /etc is a ReadOnlyPathError', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    await using data = await docker.volumes.create({
      Labels: { [TEST_LABEL]: run },
    });
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
        HostConfig: {
          ReadonlyRootfs: true,
          Mounts: [{ Type: 'volume', Source: data.name, Target: '/data' }],
        },
      });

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
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('writeFiles() into a read-only mount of a container with a writable root filesystem is a ReadOnlyPathError', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
        HostConfig: {
          Mounts: [
            // An image mount is read-only. An engine at API 1.51 refuses a read-only anonymous volume.
            { Type: 'image', Source: IMAGE, Target: '/ro' },
          ],
        },
      });

      // Act
      const refused = container.writeFiles([
        { path: '/ro/app.conf', data: 'x' },
      ]);

      // Assert
      await assert.rejects(refused, (error) => {
        assert.ok(error instanceof ReadOnlyPathError);
        assert.equal(error.path, '/ro');
        return true;
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('putArchive() with copyUIDGID gives the entry to the user of the container; without it, and in writeFiles(), the owner in the archive stays', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        User: '1000:1000',
        Labels: { [TEST_LABEL]: run },
      });
      await container.start();
      await container.writeFiles([
        { path: '/tmp/source/owned.txt', data: 'owned\n' },
      ]);

      await container.writeFiles([
        { path: '/tmp/kept/x', directory: true },
        { path: '/tmp/copied/x', directory: true },
      ]);

      // Act
      await container.putArchive(
        '/tmp/kept',
        await container.getArchive('/tmp/source/owned.txt'),
      );
      await container.putArchive(
        '/tmp/copied',
        await container.getArchive('/tmp/source/owned.txt'),
        { copyUIDGID: true },
      );

      // Assert
      assert.equal(
        await shell(
          container,
          "stat -c '%u %g' /tmp/source/owned.txt /tmp/kept/owned.txt /tmp/copied/owned.txt",
        ),
        '0 0\n0 0\n1000 1000\n',
      );
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('writeFiles() with copyUIDGID gives each entry and each directory it creates to the user of the container, and an existing directory keeps its owner', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        User: 'guest',
        Labels: { [TEST_LABEL]: run },
      });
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
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a file for writeFiles() with copyUIDGID has no owner of its own', () => {
    const file = { path: '/srv/x', data: 'x', uid: 1 };

    // @ts-expect-error The user of the container owns the file, so it has no uid.
    const owned: ContainerUserFile = file;

    assert.equal(owned.path, '/srv/x');
  });

  test('writeFiles() of a file onto a directory rejects, and the tree of the directory stays', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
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
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('writeFiles() of a directory onto a file rejects, and the file stays', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
      await container.writeFiles([
        { path: '/workspace/file.txt', data: 'keep\n' },
      ]);

      // Act
      const refused = container.writeFiles([
        { path: '/workspace/file.txt', directory: true },
      ]);

      // Assert
      await assert.rejects(refused, (error) => {
        assert.ok(error instanceof DockerEngineError);
        assert.match(error.message, /^cannot overwrite non-directory /);
        return true;
      });
      assert.equal(
        new TextDecoder().decode(
          await container.readFile('/workspace/file.txt'),
        ),
        'keep\n',
      );
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('getArchive() of a directory is a tar stream of its entries', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
      await container.writeFiles([
        { path: '/srv/tree/a.txt', data: 'a' },
        { path: '/srv/tree/sub/b.txt', data: 'b' },
        { path: '/srv/tree/empty', directory: true },
      ]);

      // Act
      const names = await tarNames(await container.getArchive('/srv/tree'));

      // Assert
      assert.deepEqual(names, [
        'tree',
        'tree/a.txt',
        'tree/empty',
        'tree/sub',
        'tree/sub/b.txt',
      ]);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});
