import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import {
  Agent,
  type IncomingMessage,
  type RequestOptions,
  request,
} from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { TemporaryFiles } from '@zukhruf/fs';
import { PipeEndpoint } from '@zukhruf/pipes';
import { Command, ExitError } from '@zukhruf/process';

import { TcpEndpoint } from '../index.ts';
import { HttpServer } from './index.ts';

const netIndex = JSON.stringify(import.meta.resolve('../index.ts'));
const httpIndex = JSON.stringify(import.meta.resolve('./index.ts'));

/** Runs `source` as an ES module in its own Node.js, and throws when it does not exit 0. */
async function runChild(source: string): Promise<string> {
  const run = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('the child', run);
  return run.stdout;
}

/** Resolves with the response of one request, and its body. */
async function get(
  options: RequestOptions,
): Promise<{ response: IncomingMessage; body: string }> {
  const sent = request(options);
  sent.end();
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    sent.once('response', resolve).once('error', reject);
  });
  response.setEncoding('utf8');
  let body = '';
  for await (const chunk of response) body += String(chunk);
  return { response, body };
}

test('an HTTP serving on a TcpEndpoint answers at its origin, http://127.0.0.1:<port>', async () => {
  const server = new HttpServer((request, response) => {
    response.writeHead(201, { 'x-net': 'yes' });
    response.end(request.url);
  });

  await using site = await server.serve(new TcpEndpoint());

  assert.equal(site.origin, `http://127.0.0.1:${site.address.port}`);
  const answer = await fetch(`${site.origin}/path?value=1`);
  assert.equal(answer.status, 201);
  assert.equal(answer.headers.get('x-net'), 'yes');
  assert.equal(await answer.text(), '/path?value=1');
});

test('the options of http.createServer reach the server of the serving', async () => {
  const server = new HttpServer((_request, response) => response.end(), {
    maxHeaderSize: 1024,
  });
  await using site = await server.serve(new TcpEndpoint());

  const answer = await fetch(site.origin, {
    headers: { 'x-big': 'a'.repeat(4096) },
  });

  assert.equal(answer.status, 431);
});

test('close destroys the connection of an unfinished response and resolves', async () => {
  const server = new HttpServer((_request, response) => {
    response.writeHead(200);
    response.write('unfinished');
  });
  const site = await server.serve(new TcpEndpoint());
  const answer = await fetch(site.origin);
  const bodyFailed = assert.rejects(answer.text(), TypeError);

  await site.close();

  await bodyFailed;
  assert.equal(site.connections, 0);
  await assert.rejects(
    fetch(site.origin),
    (error: { cause?: { code?: unknown } }) =>
      error.cause?.code === 'ECONNREFUSED',
  );
});

test('close destroys a socket that an upgrade took', async () => {
  const upgraded: Duplex[] = [];
  const server = new HttpServer((_request, response) => response.end(), {
    upgrade: (_request, socket) => {
      upgraded.push(socket);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: raw\r\n\r\n',
      );
    },
  });
  const site = await server.serve(new TcpEndpoint());
  const asked = request(site.origin, {
    headers: { Connection: 'Upgrade', Upgrade: 'raw' },
  });
  asked.end();
  const client = await new Promise<Socket>((resolve) => {
    asked.once('upgrade', (_response, socket) => {
      resolve(socket);
    });
  });
  const clientClosed = once(client, 'close');

  await site.close();

  assert.equal(upgraded.length, 1);
  assert.equal(upgraded[0]?.destroyed, true);
  await clientClosed;
});

test('shutdown ends an idle keep-alive connection at once, and resolves', async (t) => {
  const server = new HttpServer((_request, response) => response.end('ok'));
  const site = await server.serve(new TcpEndpoint());
  const agent = new Agent({ keepAlive: true });
  try {
    const { body } = await get({ ...hostOf(site.address), agent });
    assert.equal(site.connections, 1);

    await site.shutdown(t.signal);

    assert.equal(body, 'ok');
    assert.equal(site.connections, 0);
  } finally {
    agent.destroy();
  }
});

test('shutdown lets a response in flight finish, then ends its connection and resolves', async (t) => {
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const arrived: PromiseWithResolvers<void> = Promise.withResolvers();
  const server = new HttpServer(async (_request, response) => {
    arrived.resolve();
    await release.promise;
    response.end('finished');
  });
  const site = await server.serve(new TcpEndpoint());
  const agent = new Agent({ keepAlive: true });
  try {
    const answer = get({ ...hostOf(site.address), agent });
    await arrived.promise;
    const shutdown = site.shutdown(t.signal);

    release.resolve();

    assert.equal((await answer).body, 'finished');
    await shutdown;
    assert.equal(site.connections, 0);
  } finally {
    agent.destroy();
  }
});

test('at the abort of its signal, shutdown destroys a connection with a request in flight and rejects with the reason', async () => {
  const arrived: PromiseWithResolvers<void> = Promise.withResolvers();
  const server = new HttpServer(() => {
    arrived.resolve();
  });
  const site = await server.serve(new TcpEndpoint());
  const answer = fetch(site.origin);
  await arrived.promise;
  const controller = new AbortController();
  const reason = new Error('the grace ended');

  const shutdown = site.shutdown(controller.signal);
  controller.abort(reason);

  await assert.rejects(shutdown, reason);
  await assert.rejects(answer, TypeError);
  assert.equal(site.connections, 0);
});

test('an HTTP serving on a PipeEndpoint answers a request on its path, and has no origin', async () => {
  await using directory = await new TemporaryFiles().directory('net-http-');
  const server = new HttpServer((request, response) => {
    response.end(`pipe ${String(request.url)}`);
  });
  await using site = await server.serve(
    new PipeEndpoint(join(directory.path, 'http.sock'), { prefix: 'net' }),
  );

  const { body } = await get({ socketPath: site.address.path, path: '/ping' });

  assert.equal(body, 'pipe /ping');
  // @ts-expect-error a serving on a pipe has no URL, so it has no origin
  assert.equal(site.origin, undefined);
  assert.equal('origin' in site, false);
});

test('a rejected async handler fails its process with its own error', async () => {
  const run = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
      const { TcpEndpoint } = await import(${netIndex});
      const { HttpServer } = await import(${httpIndex});
      await using site = await new HttpServer(async () => {
        throw new Error('the fake broke');
      }).serve(new TcpEndpoint());
      await fetch(site.origin);
      `,
    ],
    { env: process.env, clock: globalThis },
  ).run();

  assert.equal(run.exitCode, 1, run.output);
  assert.ok(run.stderr.includes('Error: the fake broke'), run.stderr);
});

test('close waits until fetch has closed each connection that the serving closed, so the next test keeps the timers that it fakes', async () => {
  await runChild(`
    import assert from 'node:assert/strict';
    import { test } from 'node:test';
    import { setImmediate } from 'node:timers/promises';
    const { TcpEndpoint } = await import(${netIndex});
    const { HttpServer } = await import(${httpIndex});

    setTimeout(() => {
      console.error('the child did not end in 20 s');
      process.exit(124);
    }, 20_000).unref();

    const turns = async () => {
      for (let turn = 0; turn < 5; turn += 1) await setImmediate();
    };

    test('a test that requests under fake timers', async (t) => {
      await using site = await new HttpServer((_request, response) => {
        response.end('ok');
      }).serve(new TcpEndpoint());
      t.mock.timers.enable({ apis: ['setTimeout'] });
      assert.equal(await (await fetch(site.origin)).text(), 'ok');
      t.mock.timers.tick(1_000);
      await turns();
    });

    test('the next test fires its own fake timer', async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let fired = false;
      setTimeout(() => {
        fired = true;
      }, 1);
      await turns();
      t.mock.timers.tick(1);
      assert.equal(fired, true);
    });
  `);
});

test('close after a fetch settles in a process that nothing else holds open', async () => {
  const stdout = await runChild(`
    const { TcpEndpoint } = await import(${netIndex});
    const { HttpServer } = await import(${httpIndex});

    setTimeout(() => {
      console.error('the child did not end in 20 s');
      process.exit(124);
    }, 20_000).unref();

    const site = await new HttpServer((_request, response) => {
      response.end('ok');
    }).serve(new TcpEndpoint());
    await (await fetch(site.origin)).text();
    await site.close();
    console.log('settled');
  `);

  assert.equal(stdout, 'settled\n');
});

test('in a file that awaits each test, a test whose last await is the close after a fetch passes', async () => {
  await using directory = await new TemporaryFiles().directory('net-http-');
  const file = join(directory.path, 'close.test.mjs');
  await writeFile(
    file,
    `
    import { test } from 'node:test';
    const { TcpEndpoint } = await import(${netIndex});
    const { HttpServer } = await import(${httpIndex});

    setTimeout(() => {
      console.error('the child did not end in 20 s');
      process.exit(124);
    }, 20_000).unref();

    await test('a test before', () => {});

    await test('a test that closes its serving last', async () => {
      await using site = await new HttpServer((_request, response) => {
        response.end('ok');
      }).serve(new TcpEndpoint());
      await (await fetch(site.origin)).text();
    });
    `,
  );
  // node:test marks its own test processes with NODE_TEST_CONTEXT, and a
  // node --test that inherits it skips its files as a recursive run.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;

  const run = await new Command(
    process.execPath,
    ['--test', '--test-reporter=spec', file],
    { env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('node --test', run);

  assert.match(stripVTControlCharacters(run.stdout), /^ℹ pass 2$/m);
});

test('an idle keep-alive connection stays open until the serving ends, so a request on it after a 7 s stall of the event loop gets its answer', async () => {
  // In a child, so the stall holds up no other test of this file. Node's
  // default keep-alive timer is 6 s (keepAliveTimeout 5000 + its 1000 buffer),
  // and after a longer stall, a request that fetch writes in the poll phase
  // reaches the server's socket before the timers phase destroys it (#7431).
  const stdout = await runChild(`
    import assert from 'node:assert/strict';
    import { stat } from 'node:fs/promises';
    import { setTimeout as delay } from 'node:timers/promises';
    const { TcpEndpoint } = await import(${netIndex});
    const { HttpServer } = await import(${httpIndex});

    setTimeout(() => {
      console.error('the child did not end in 30 s');
      process.exit(124);
    }, 30_000).unref();

    await using site = await new HttpServer((_request, response) => {
      response.end('ok');
    }).serve(new TcpEndpoint());
    assert.equal(await (await fetch(site.origin)).text(), 'ok');
    // A turn of the loop, so fetch keeps the connection as idle.
    await delay(50);
    // What follows runs in a poll-phase callback, as a test does after it reads a file.
    await stat(process.execPath);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7_000);

    assert.equal(await (await fetch(site.origin)).text(), 'ok');
    assert.equal(site.connections, 1);
    console.log('answered');
  `);

  assert.equal(stdout, 'answered\n');
});

test('close settles while a client in another process holds its connection open', async () => {
  await using site = await new HttpServer((_request, response) => {
    response.end('ok');
  }).serve(new TcpEndpoint());
  await using client = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
      setTimeout(() => {
        console.error('the client did not end in 20 s');
        process.exit(124);
      }, 20_000);
      await (await fetch(${JSON.stringify(site.origin)})).text();
      console.log('connected');
      `,
    ],
    { name: 'client', env: process.env, clock: globalThis },
  ).start({ ready: { line: 'connected' } });
  assert.equal(site.connections, 1);

  const first = await Promise.race([
    site.close().then(() => 'the close settled'),
    client.ended.then(() => 'the client exited'),
  ]);

  assert.equal(first, 'the close settled');
});

function hostOf(address: { address: string; port: number }): {
  host: string;
  port: number;
} {
  return { host: address.address, port: address.port };
}
