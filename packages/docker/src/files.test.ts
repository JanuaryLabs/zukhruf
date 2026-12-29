import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { packTar } from 'modern-tar';

import { TemporaryFiles } from '@zukhruf/fs';

import { fakeEngine } from './testing/fake-engine.ts';
import { ENTRY, runScenario } from './testing/scenario.ts';

describe('the files of a container', () => {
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
});
