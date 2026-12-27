import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';

import { type Tree, parseJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readManifest } from '../testing/generated-json.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../testing/generator-tree.ts';
import authGenerator from './auth/generator.ts';
import { drawPort, isTaken } from './host-port.ts';
import nodeAppGenerator from './node-app/generator.ts';
import pairGenerator from './pair/generator.ts';
import prismaGenerator from './prisma/generator.ts';
import reactAppGenerator from './react-app/generator.ts';

const backend = 'apps/backend';
const db = 'packages/db';

interface Options {
  bundler?: 'esbuild' | 'none';
  hasDatabase?: boolean;
  port?: number;
}

/** A workspace of the root package `@workspace/source`, the name that `create-nx-workspace` gives each. */
async function workspace({
  hasDatabase = false,
  ...app
}: Options = {}): Promise<Tree> {
  const tree = generatorTree('@workspace/source');
  await nodeAppGenerator(tree, { directory: backend, ...app });
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: backend, web: 'apps/web' });
  if (hasDatabase) {
    await prismaGenerator(tree, { directory: db, backend });
    await authGenerator(tree, { backend, db });
  }
  return tree;
}

/** The number that the pattern finds in each file. */
const portsIn = (tree: Tree, paths: string[], pattern: RegExp) =>
  paths.map((path) => Number(pattern.exec(generatedFile(tree, path))?.[1]));

const rootEnv = ['.env.example', '.env'];

/** Each number that names the app, the MCP server and the database on this machine. */
function addresses(tree: Tree, hasDatabase: boolean): number[][] {
  const { portless } = readManifest(tree, `${backend}/package.json`).nx.targets;
  const { mcpServers } = parseJson<{
    mcpServers: { telemetry: { url: string } };
  }>(generatedFile(tree, '.mcp.json'));
  const envFiles = (root: string) => rootEnv.map((path) => `${root}/${path}`);
  const app = [
    ...portsIn(tree, rootEnv, /^BACKEND_PORT=(\d+)$/m),
    Number(/ --app-port (\d+) /.exec(portless.command)?.[1]),
    ...portsIn(
      tree,
      ['apps/web/vite.config.ts'],
      /API_PROXY_TARGET \?\? 'http:\/\/127\.0\.0\.1:(\d+)'/,
    ),
  ];
  const mcp = [
    ...portsIn(tree, rootEnv, /^TELEMETRY_MCP_PORT=(\d+)$/m),
    Number(new URL(mcpServers.telemetry.url).port),
  ];
  if (!hasDatabase) return [app, mcp];
  const manifest = `${db}/package.json`;
  return [
    [
      ...app,
      ...portsIn(
        tree,
        envFiles(backend),
        /^BETTER_AUTH_URL=http:\/\/localhost:(\d+)$/m,
      ),
    ],
    mcp,
    [
      ...portsIn(tree, rootEnv, /^DATABASE_PORT=(\d+)$/m),
      ...portsIn(tree, [manifest], /"DATABASE_PORT": ?"(\d+)"/),
      ...portsIn(
        tree,
        [manifest],
        /"CONNECTION_STRING": ?"postgresql:\/\/postgres:postgres@127\.0\.0\.1:(\d+)\/workspace"/,
      ),
      ...portsIn(
        tree,
        [...envFiles(db), ...envFiles(backend)],
        /^CONNECTION_STRING=postgresql:\/\/postgres:postgres@127\.0\.0\.1:(\d+)\/workspace$/m,
      ),
    ],
  ];
}

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test.each([false, true], (hasDatabase) =>
    test(`two workspaces of one root name with --bundler=${bundler} and ${hasDatabase ? 'a' : 'no'} database get ports of their own, which each file of an address names`, async () => {
      const options = { bundler, hasDatabase };
      const trees = [await workspace(options), await workspace(options)];

      const ports = trees.flatMap((tree) =>
        addresses(tree, hasDatabase).map((named) => {
          const [port = Number.NaN] = named;
          assert.deepEqual(
            named,
            named.map(() => port),
          );
          assert.match(String(port), /^2\d{4}$/);
          return port;
        }),
      );

      assert.equal(new Set(ports).size, ports.length, ports.join(', '));
    }),
  ),
);

test('the containers keep the ports of their servers', async () => {
  const tree = await workspace({ hasDatabase: true });

  const compose = generatedFile(tree, 'compose.yml');
  assert.match(compose, /- 127\.0\.0\.1:\$\{BACKEND_PORT:-0\}:3000$/m);
  assert.match(compose, /^ {6}PORT: 3000$/m);
  assert.match(compose, /- 127\.0\.0\.1:\$\{DATABASE_PORT:-0\}:5432$/m);
  assert.match(compose, /- 127\.0\.0\.1:\$\{TELEMETRY_MCP_PORT:-0\}:8000$/m);
  assert.match(generatedFile(tree, `${backend}/Dockerfile`), /^EXPOSE 3000$/m);
  assert.match(generatedFile(tree, `${backend}/.env.example`), /^PORT=3000$/m);
});

test('a second run of each generator changes no port', async () => {
  const tree = await workspace({ hasDatabase: true });
  const before = fileContents(tree);

  await nodeAppGenerator(tree, { directory: backend });
  await pairGenerator(tree, { api: backend, web: 'apps/web' });
  await prismaGenerator(tree, { directory: db, backend });
  await authGenerator(tree, { backend, db });

  assert.deepEqual(fileContents(tree), before);
});

test('--port sets the port of the app in each file that names it, and not the one of its container', async () => {
  const tree = await workspace({ port: 4100 });

  const [app = []] = addresses(tree, false);
  assert.deepEqual(new Set(app), new Set([4100]));
  assert.match(generatedFile(tree, `${backend}/Dockerfile`), /^EXPOSE 3000$/m);
});

test('a port that the root .env.example has wins', async () => {
  const tree = generatorTree();
  tree.write('.env.example', 'BACKEND_PORT=4100\nTELEMETRY_MCP_PORT=4200\n');

  await nodeAppGenerator(tree, { directory: backend, port: 4300 });

  assert.match(
    generatedFile(tree, `${backend}/package.json`),
    / --app-port 4100 /,
  );
  assert.match(generatedFile(tree, '.mcp.json'), /127\.0\.0\.1:4200\/mcp/);
  assert.match(generatedFile(tree, '.env.example'), /^BACKEND_PORT=4100$/m);
});

test('root env files that are gone come back with the ports that the other files name', async () => {
  const tree = await workspace();
  const before = addresses(tree, false);
  for (const path of rootEnv) tree.delete(path);

  await nodeAppGenerator(tree, { directory: backend });

  assert.deepEqual(addresses(tree, false), before);
});

void test.each(
  ['BACKEND_PORT=0', 'BACKEND_PORT=', 'BACKEND_PORT=${PORT}'],
  (line) =>
    test(`a root .env.example with ${line} stops node-app, because the other files need the number`, async () => {
      const tree = generatorTree();
      tree.write('.env.example', `${line}\n`);

      await assert.rejects(nodeAppGenerator(tree, { directory: backend }), {
        message: `BACKEND_PORT in the root .env.example is ${JSON.stringify(line.slice('BACKEND_PORT='.length))}, which is no fixed port, and the generators write the port into other files too. Give it a port of this machine, or remove the line to get a free one.`,
      });
    }),
);

test('a draw leaves out the ports that the workspace gives out and those that a process has', async () => {
  await using holder = createServer();
  await once(holder.listen({ host: '127.0.0.1', port: 0 }), 'listening');
  const held = portOf(holder.address());
  const free = await freePort();
  const draws = [4100, held, free].values();

  const port = await drawPort(new Set([4100]), () => draws.next().value ?? 0);

  assert.equal(port, free);
});

void test.each(
  [
    { platform: 'win32', taken: true },
    { platform: 'linux', taken: false },
    { platform: 'darwin', taken: false },
  ] as const,
  ({ platform, taken }) =>
    test(`EACCES on ${platform} ${taken ? 'is a port that Windows keeps for itself, so the draw goes on' : 'is a sandbox that refuses each port, so it ends the draw'}`, () => {
      const error = Object.assign(new Error('listen EACCES'), {
        code: 'EACCES',
      });

      assert.equal(isTaken(error, platform), taken);
    }),
);

async function freePort(): Promise<number> {
  await using server = createServer();
  await once(server.listen({ host: '127.0.0.1', port: 0 }), 'listening');
  return portOf(server.address());
}

function portOf(address: AddressInfo | string | null): number {
  if (address === null || typeof address === 'string')
    throw new TypeError('The server listens on no TCP port.');
  return address.port;
}
