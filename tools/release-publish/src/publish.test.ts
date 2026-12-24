import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

const workspaceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const publish = join(
  workspaceRoot,
  '.github/actions/nx-release-publish/publish.mjs',
);

// The script waits up to ten minutes twice. This preload makes each wait of
// node:timers/promises return at once and moves Date.now ahead by its length,
// so a wait for a version that never comes ends in a moment. Nothing else moves
// Date.now, so the seconds that the script prints do not depend on the machine.
const fastClock = `data:text/javascript,${encodeURIComponent(`
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
let ahead = 0;
const start = Date.now();
Date.now = () => start + ahead;
timers.setTimeout = async (ms, value) => {
  ahead += ms;
  return value;
};
syncBuiltinESMExports();
`)}`;

// npm's answer to a publish, and how many polls of the version still answer
// 404 before the registry serves it, or false for never.
type PublishAnswer =
  | { readonly status: 200; readonly serves: number | false }
  | {
      readonly status: 403;
      readonly error: string;
      readonly serves: number | false;
    };

// npm's registry on a local port, for packages of version 0.1.1. A PUT of a
// package is its publish: answer gives npm's answer to the nth publish of a
// name, and when the registry serves its version. GET /<name>/0.1.1 answers
// 200 once the registry serves that version and 404 before, as
// registry.npmjs.org does; GET /<name>, the npm view that Nx's publish runs
// first, answers 404. Each publish is kept by name.
async function registry(
  served: readonly string[],
  answer: (name: string, nth: number) => PublishAnswer,
) {
  const serving = new Set(served);
  const staging = new Map<string, number>();
  const published: string[] = [];
  const server = new HttpServer(async (request, response) => {
    await text(request);
    const path = decodeURIComponent(request.url ?? '').slice(1);
    if (request.method === 'PUT') {
      published.push(path);
      const answered = answer(
        path,
        published.filter((name) => name === path).length,
      );
      if (answered.serves !== false) staging.set(path, answered.serves);
      response.writeHead(answered.status, {
        'content-type': 'application/json',
      });
      response.end(
        JSON.stringify(
          answered.status === 403 ? { error: answered.error } : {},
        ),
      );
      return;
    }
    const [name = '', version] = path.split('/');
    const polls = staging.get(name);
    if (version === '0.1.1' && polls !== undefined) {
      if (polls === 0) serving.add(name);
      else staging.set(name, polls - 1);
    }
    if (version === '0.1.1' && serving.has(name)) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ name, version }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(
      version === undefined
        ? '{"error":"Not found"}'
        : `"version not found: ${version}"`,
    );
  });
  const site = await server.serve(new TcpEndpoint());
  return {
    origin: site.origin,
    published,
    [Symbol.asyncDispose]: () => site[Symbol.asyncDispose](),
  };
}

// An Nx workspace whose release projects a and b are at 0.1.1, as nx release
// version leaves them; b depends on a. Its .npmrc names the registry.
async function workspace(origin: string) {
  const host = new URL(origin).host;
  const folder = await new TemporaryFiles().directory('release-publish-', {
    files: {
      'package.json': JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['packages/*'],
      }),
      'nx.json': JSON.stringify({
        release: { projects: ['tag:npm:public'] },
      }),
      '.npmrc': `registry=${origin}/\n//${host}/:_authToken=test\n`,
      'packages/a/package.json': JSON.stringify({
        name: 'a',
        version: '0.1.1',
        nx: { tags: ['npm:public'] },
      }),
      'packages/b/package.json': JSON.stringify({
        name: 'b',
        version: '0.1.1',
        dependencies: { a: '0.1.1' },
        nx: { tags: ['npm:public'] },
      }),
    },
  });
  await symlink(
    join(workspaceRoot, 'node_modules'),
    join(folder.path, 'node_modules'),
  );
  return folder;
}

function run(folder: string, args: readonly string[] = []) {
  return new Command(
    process.execPath,
    ['--import', fastClock, publish, ...args],
    {
      env: {
        ...process.env,
        NX_DAEMON: 'false',
        NX_NO_CLOUD: 'true',
        npm_config_userconfig: join(folder, 'user.npmrc'),
      },
      clock: globalThis,
      cwd: folder,
    },
  ).run();
}

const staged = 'Cannot publish over previously staged version';

interface SecondPublish {
  readonly name: string;
  readonly answer: (name: string) => PublishAnswer;
  readonly npm: (origin: string, name: string) => string;
}

void test.each(
  [
    {
      name: 'published',
      answer: () => ({ status: 200, serves: false }),
      npm: () => 'published',
    },
    {
      name: 'staged',
      answer: () => ({ status: 403, error: staged, serves: false }),
      npm: () => staged,
    },
    {
      name: 'denied',
      answer: (name) => ({
        status: 403,
        error: `You do not have permission to publish "${name}".`,
        serves: false,
      }),
      npm: (origin, name) =>
        `403 Forbidden - PUT ${origin}/${name} - You do not have permission to publish "${name}".`,
    },
  ] satisfies readonly SecondPublish[],
  (second) =>
    test(`a version that npm takes and the registry never serves fails the run, when npm answers the second publish ${second.name}`, async () => {
      await using fake = await registry([], (name, nth) =>
        nth === 1 ? { status: 200, serves: false } : second.answer(name),
      );
      await using folder = await workspace(fake.origin);

      const { exitCode, stderr } = await run(folder.path);

      assert.equal(exitCode, 1, stderr);
      assert.deepEqual(fake.published, ['a', 'b', 'a', 'b']);
      assert.deepEqual(
        stderr.trim().split('\n').slice(-2),
        ['a', 'b'].map(
          (name) =>
            `${name}@0.1.1 is not on the registry: npm answered "${second.npm(fake.origin, name)}", ${fake.origin}/${name}/0.1.1 answers 404 "version not found: 0.1.1"`,
        ),
      );
    }),
);

void test('a version that npm answers as staged passes once the registry serves it', async () => {
  await using fake = await registry(['a'], (_name, nth) =>
    nth === 1
      ? { status: 200, serves: false }
      : {
          status: 403,
          error: staged,
          serves: 0,
        },
  );
  await using folder = await workspace(fake.origin);

  const { exitCode, stdout, stderr } = await run(folder.path);

  assert.equal(exitCode, 0, stderr);
  assert.deepEqual(fake.published, ['b', 'b']);
  assert.match(stdout, /^b@0\.1\.1 is on the registry after \d+ s\.$/m);
});

void test('a run publishes only the version that the registry lacks', async () => {
  await using fake = await registry(['a'], () => ({
    status: 200,
    serves: 0,
  }));
  await using folder = await workspace(fake.origin);

  const { exitCode, stdout, stderr } = await run(folder.path);

  assert.equal(exitCode, 0, stderr);
  assert.deepEqual(fake.published, ['b']);
  assert.match(stdout, /^b@0\.1\.1 is on the registry after 0 s\.$/m);
});

void test('a run publishes only the release projects that --projects selects', async () => {
  await using fake = await registry([], () => ({ status: 200, serves: 0 }));
  await using folder = await workspace(fake.origin);

  const { exitCode, stderr } = await run(folder.path, ['--projects=*,!b']);

  assert.equal(exitCode, 0, stderr);
  assert.deepEqual(fake.published, ['a']);
});

void test('a run waits for a version that npm stages for nearly ten minutes, polling every 15 s, and publishes it once', async () => {
  await using fake = await registry(['a'], () => ({
    status: 200,
    serves: 39,
  }));
  await using folder = await workspace(fake.origin);

  const { exitCode, stdout, stderr } = await run(folder.path);

  assert.equal(exitCode, 0, stderr);
  assert.deepEqual(fake.published, ['b']);
  assert.match(stdout, /^b@0\.1\.1 is on the registry after 585 s\.$/m);
});

void test('a run publishes nothing when the registry serves every version', async () => {
  await using fake = await registry(['a', 'b'], () => ({
    status: 200,
    serves: 0,
  }));
  await using folder = await workspace(fake.origin);

  const { exitCode, stderr } = await run(folder.path);

  assert.equal(exitCode, 0, stderr);
  assert.deepEqual(fake.published, []);
});
