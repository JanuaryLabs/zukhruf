import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import {
  NameConflictError,
  OwnedVolume,
  VolumeInUseError,
  VolumeNotFoundError,
} from '@zukhruf/docker';

import {
  TEST_LABEL,
  connect,
  containerBody,
  ownerLabels,
} from './testing/engine.ts';

describe('docker.volumes', () => {
  test('create() with a taken name rejects with NameConflictError, and createOrGet() gives the existing volume, with no disposal, and leaves it in place', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const labels = await ownerLabels(t.signal);
    await using first = await docker.volumes.create({
      Name: randomUUID(),
      Labels: { ...labels, owner: 'first' },
    });

    // Act
    const second = docker.volumes.create({
      Name: first.name,
      Labels: { ...labels, owner: 'second' },
    });
    await Promise.allSettled([second]);
    const result = await docker.volumes.createOrGet({
      Name: first.name,
      Labels: { ...labels, owner: 'third' },
    });

    // Assert
    await assert.rejects(second, (error) => {
      assert.ok(error instanceof NameConflictError);
      assert.equal(error.kind, 'volume');
      assert.equal(error.takenName, first.name);
      return true;
    });
    assert.equal(result.created, false);
    assert.equal(result.volume.name, first.name);
    assert.equal(result.volume instanceof OwnedVolume, false);
    assert.equal(Symbol.asyncDispose in result.volume, false);
    assert.equal((await result.volume.inspect()).Labels?.owner, 'first');
  });

  test('createOrGet() with a free name creates the volume and gives an OwnedVolume whose disposal removes it', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const name = randomUUID();

    // Act
    const result = await docker.volumes.createOrGet({
      Name: name,
      Labels: await ownerLabels(t.signal),
    });
    const inspected = await result.volume.inspect();
    if (result.created) await result.volume[Symbol.asyncDispose]();

    // Assert
    assert.equal(result.created, true);
    assert.ok(result.volume instanceof OwnedVolume);
    assert.equal(inspected.Name, name);
    assert.equal(await docker.volumes.find(name), undefined);
  });

  test('remove() of a volume that a container uses rejects with VolumeInUseError', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using volume = await docker.volumes.create({
      Labels: await ownerLabels(t.signal),
    });
    await using _user = await docker.containers.create(
      await containerBody(t.signal, {
        HostConfig: {
          Mounts: [{ Type: 'volume', Source: volume.name, Target: '/data' }],
        },
      }),
    );

    // Act
    const removing = volume.remove();

    // Assert
    await assert.rejects(removing, (error) => {
      assert.ok(error instanceof VolumeInUseError);
      assert.equal(error.volume, volume.name);
      assert.equal(error.status, 409);
      return true;
    });
    assert.ok(await docker.volumes.find(volume.name));
  });

  test('inspect() of a removed volume rejects with VolumeNotFoundError, its remove() resolves, and find() gives undefined', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const volume = await docker.volumes.create({
      Labels: await ownerLabels(t.signal),
    });
    await volume.remove();

    // Act
    const inspecting = volume.inspect();
    await Promise.allSettled([inspecting]);
    const removing = volume.remove();
    const found = await docker.volumes.find(volume.name);

    // Assert
    await assert.rejects(inspecting, (error) => {
      assert.ok(error instanceof VolumeNotFoundError);
      assert.equal(error.volume, volume.name);
      return true;
    });
    await removing;
    assert.equal(found, undefined);
  });

  test('a volume with no name gets one from the engine, list() with a label filter gives it, and the disposal of its OwnedVolume removes it', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const mark = randomUUID();
    const filters = { label: [`${TEST_LABEL}=${mark}`] };
    const volume = await docker.volumes.create({
      Labels: { ...(await ownerLabels(t.signal)), [TEST_LABEL]: mark },
    });

    // Act
    const listed = (await docker.volumes.list({ filters })).map(
      ({ Name }) => Name,
    );
    await volume[Symbol.asyncDispose]();

    // Assert
    assert.notEqual(volume.name, '');
    assert.deepEqual(listed, [volume.name]);
    assert.equal(await docker.volumes.find(volume.name), undefined);
    assert.deepEqual(await docker.volumes.list({ filters }), []);
  });
});
