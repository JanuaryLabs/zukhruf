import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe } from 'node:test';

import { Latch } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { fakeEngine } from './testing/fake-engine.ts';
import { ENTRY, lastJson, runScenario } from './testing/scenario.ts';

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
  test(`container.remove({ ref: false }): the process exits by itself although the engine stopped answering`, async (t) => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('docker-test-');
    await using engine = await fakeEngine({
      directory: scratch.path,
      apiVersion: '1.51',
      answer: silentAt(/^DELETE /),
    });

    // Act
    const result = await runScenario(
      scenario(
        { host: engine.host },
        pending('container.remove({ ref: false })'),
      ),
      {},
      t.signal,
    );

    // Assert
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(lastJson(result), { pending: true });
  });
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
