import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe } from 'node:test';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  SSH_HOST,
  clientFlags,
  engineForSshd,
  engineVariables,
  ready,
  skipWithout,
  startEngineSshd,
} from './testing/engine-sshd.ts';
import { fakeEngine } from './testing/fake-engine.ts';
import {
  ENTRY,
  inheritedEnvironment,
  lastJson,
  runScenario,
} from './testing/scenario.ts';

const sshEngine = await engineForSshd();

/** The id of the one container of the engines of this file. */
const CONTAINER = 'c0ffee';

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

/**
 * The answers of an engine that stops answering at the request that `silent`
 * matches ('METHOD /path'). GET /info waits for that request, so a scenario
 * that waits for info() lives until the engine has the silent request, and
 * from then on only that request can keep it running.
 */
function silentAt(silent: RegExp) {
  const reached = new Latch();
  return (request: IncomingMessage, response: ServerResponse) => {
    const asked = `${String(request.method)} ${String(request.url)}`;
    if (silent.test(asked)) {
      reached.open();
      return;
    }
    if (asked.endsWith('/info')) {
      void reached.wait().then(() => json(response, 200, {}));
      return;
    }
    if (/^POST \S+\/(?:containers\/create|exec)(?:\?|$)/.test(asked)) {
      json(response, 201, { Id: CONTAINER });
      return;
    }
    if (request.method === 'DELETE') {
      json(response, 409, { message: 'removal is in progress' });
      return;
    }
    json(response, 200, {
      Id: CONTAINER,
      State: { Status: 'removing' },
      Running: true,
      ExitCode: null,
    });
  };
}

/** A scenario that connects with `connect` and then runs `body`. */
const scenario = (connect: object, body: string) => `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({ ...${JSON.stringify(connect)}, environment: process.env, clock: globalThis });
${body}
`;

/** Starts `call`, and then waits only until the engine has its silent request. */
const pending = (call: string) => `
const container = await docker.containers.find(${JSON.stringify(CONTAINER)});
void ${call};
await docker.info();
console.log(JSON.stringify({ pending: true }));
`;

describe('a call with ref: false', () => {
  void test.each(
    [
      {
        call: `docker.containers.create({ Image: 'a' }, { ref: false })`,
        silent: /^POST \S+\/containers\/create/,
      },
      {
        call: `docker.containers.run({ Image: 'a' }, { ref: false })`,
        silent: /^POST \S+\/containers\/create/,
      },
      {
        call: `docker.containers.inspect('b', { ref: false })`,
        silent: /^GET \S+\/containers\/b\/json/,
      },
      {
        call: `docker.containers.find('b', { ref: false })`,
        silent: /^GET \S+\/containers\/b\/json/,
      },
      {
        call: `docker.containers.list({ ref: false })`,
        silent: /^GET \S+\/containers\/json/,
      },
      { call: `container.remove({ ref: false })`, silent: /^DELETE / },
      { call: `container.start({ ref: false })`, silent: /^POST \S+\/start/ },
      { call: `container.stop({ ref: false })`, silent: /^POST \S+\/stop/ },
      { call: `container.wait({ ref: false })`, silent: /^POST \S+\/wait/ },
      {
        call: `container.exec({ Cmd: ['true'] }, { ref: false })`,
        silent: /^POST \S+\/exec/,
      },
      {
        call: `container.stat('/a', { ref: false })`,
        silent: /^HEAD \S+\/archive/,
      },
      {
        call: `container.putArchive('/a', new Uint8Array(1), { ref: false })`,
        silent: /^PUT \S+\/archive/,
      },
      {
        call: `docker.images.list({ ref: false })`,
        silent: /^GET \S+\/images\/json/,
      },
      {
        call: `docker.images.pull('a', { ref: false })`,
        silent: /^POST \S+\/images\/create/,
      },
      {
        call: `docker.volumes.create({}, { ref: false })`,
        silent: /^POST \S+\/volumes\/create/,
      },
      {
        call: `docker.networks.create({ Name: 'a' }, { ref: false })`,
        silent: /^POST \S+\/networks\/create/,
      },
      {
        call: `docker.events({ ref: false })[Symbol.asyncIterator]().next()`,
        silent: /^GET \S+\/events/,
      },
    ],
    ({ call, silent }) =>
      test(`${call}: the process exits by itself although the engine stopped answering`, async (t) => {
        // Arrange
        await using scratch = await new TemporaryFiles().directory(
          'docker-test-',
        );
        await using engine = await fakeEngine({
          directory: scratch.path,
          apiVersion: '1.51',
          answer: silentAt(silent),
        });

        // Act
        const result = await runScenario(
          scenario({ host: engine.host }, pending(call)),
          {},
          t.signal,
        );

        // Assert
        assert.equal(result.exitCode, 0, result.stderr);
        assert.deepEqual(lastJson(result), { pending: true });
      }),
  );

  void test.each(
    [
      {
        name: 'the inspect after a refused start',
        call: 'container.start({ ref: false })',
        refused: /^POST \S+\/start/,
      },
      {
        name: 'the inspect after a refused exec',
        call: `container.exec({ Cmd: ['true'] }, { ref: false })`,
        refused: /^POST \S+\/exec/,
      },
      {
        name: 'the lookup after a taken name',
        call: `docker.containers.createOrGet({ Image: 'a' }, { name: 'taken', ref: false })`,
        refused: /^POST \S+\/containers\/create/,
      },
    ],
    ({ name, call, refused }) =>
      test(`covers the later requests of the call: ${name}`, async (t) => {
        // Arrange: a 409 makes the call send its inspect, and that one gets no answer.
        await using scratch = await new TemporaryFiles().directory(
          'docker-test-',
        );
        const reached = new Latch();
        let refusals = 0;
        await using engine = await fakeEngine({
          directory: scratch.path,
          apiVersion: '1.51',
          answer: (request, response) => {
            const asked = `${String(request.method)} ${String(request.url)}`;
            if (refused.test(asked)) {
              refusals += 1;
              json(response, 409, { message: 'refused' });
              return;
            }
            if (asked.endsWith('/info')) {
              void reached.wait().then(() => json(response, 200, {}));
              return;
            }
            if (refusals > 0) {
              reached.open();
              return;
            }
            json(response, 200, { Id: CONTAINER });
          },
        });

        // Act
        const result = await runScenario(
          scenario({ host: engine.host }, pending(call)),
          {},
          t.signal,
        );

        // Assert
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(refusals, 1);
      }),
  );

  test('covers the request that goes again on a new connection', async (t) => {
    // Arrange: the engine closes the kept connection of the first list, and never answers the second.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const again = new Latch();
    let lists = 0;
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url?.endsWith('/info')) {
          void again.wait().then(() => json(response, 200, {}));
          return;
        }
        if (!request.url?.includes('/containers/json')) {
          json(response, 200, { Id: CONTAINER });
          return;
        }
        lists += 1;
        if (lists === 1) request.socket.destroy();
        else again.open();
      },
    });

    // Act
    const result = await runScenario(
      scenario(
        { host: engine.host },
        pending('docker.containers.list({ ref: false })'),
      ),
      {},
      t.signal,
    );

    // Assert
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(lists, 2);
  });

  test(
    'through ssh, the process exits by itself although the engine stopped answering',
    {
      skip: skipWithout(sshEngine),
    },
    async (t) => {
      // Arrange
      await using scratch = await new TemporaryFiles().directory(
        'docker-test-',
      );
      await using engine = await fakeEngine({
        directory: scratch.path,
        apiVersion: '1.51',
        answer: silentAt(/^DELETE /),
      });
      await using sshd = await startEngineSshd({
        ...engineVariables(ready(sshEngine)),
        DOCKER_HOST: engine.host,
      });
      const sshFlags = await clientFlags(sshd);

      // Act
      const result = await runScenario(
        scenario(
          { host: SSH_HOST, sshFlags },
          pending('container.remove({ ref: false })'),
        ),
        inheritedEnvironment(),
        t.signal,
      );

      // Assert
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(lastJson(result), { pending: true });
      await sshd.connectionsEnded({ signal: t.signal });
    },
  );
});

/**
 * Starts a list without ref. Once the engine has it, the process sends an
 * info() with ref: false and has nothing else to do: a list that does not keep
 * the process running lets it end before it can read an answer to either.
 */
const listed = `
void docker.containers.list().then(() => console.log(JSON.stringify({ answered: true })));
await docker.info();
void docker.info({ ref: false });
`;

/**
 * The answers to `listed`: the first info() gets its answer once the engine
 * has the list, and the list gets its answer at the second info().
 */
function answersAtSecondInfo() {
  const reached = new Latch();
  const second = new Latch();
  let infos = 0;
  return {
    info(response: ServerResponse): void {
      infos += 1;
      if (infos === 2) second.open();
      void (infos === 1 ? reached : second)
        .wait()
        .then(() => json(response, 200, {}));
    },
    list(response: ServerResponse): void {
      reached.open();
      void second.wait().then(() => json(response, 200, []));
    },
  };
}

describe('a call without ref', () => {
  test('keeps the process running until its answer', async (t) => {
    // Arrange: a process that did not wait would end before this answer.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const answers = answersAtSecondInfo();
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url?.endsWith('/info')) {
          answers.info(response);
          return;
        }
        answers.list(response);
      },
    });

    // Act
    const result = await runScenario(
      scenario({ host: engine.host }, listed),
      {},
      t.signal,
    );

    // Assert
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(lastJson(result), { answered: true });
  });

  test('keeps the process running also on the kept connection of a call with ref: false', async (t) => {
    // Arrange: a timer keeps the scenario running until the first call has its answer.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    const connections = new Set<unknown>();
    const answers = answersAtSecondInfo();
    let lists = 0;
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: (request, response) => {
        if (request.url?.endsWith('/info')) {
          answers.info(response);
          return;
        }
        connections.add(request.socket);
        lists += 1;
        if (lists === 1) {
          json(response, 200, []);
          return;
        }
        answers.list(response);
      },
    });

    // Act
    const result = await runScenario(
      scenario(
        { host: engine.host },
        `const running = setInterval(() => {}, 1000);
await docker.containers.list({ ref: false });
await new Promise((resolve) => setImmediate(resolve));
clearInterval(running);
${listed}`,
      ),
      {},
      t.signal,
    );

    // Assert
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(lastJson(result), { answered: true });
    assert.equal(lists, 2);
    assert.equal(connections.size, 1, 'both calls use one connection');
  });
});

describe('container.spawn({ ref: false }) on an engine that stopped answering', () => {
  test('the process exits by itself although the exit-code inspect gets no answer', async (t) => {
    // Arrange: the output of the exec ends at once, and its inspect gets no answer.
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: silentAt(/^GET \S+\/exec\/\S+\/json/),
      hijack: (_request, socket) => {
        socket.end();
      },
    });

    // Act
    const result = await runScenario(
      scenario(
        { host: engine.host },
        pending(
          `(await container.spawn({ Cmd: ['true'] }, { ref: false })).collect()`,
        ),
      ),
      {},
      t.signal,
    );

    // Assert
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(lastJson(result), { pending: true });
  });
});
