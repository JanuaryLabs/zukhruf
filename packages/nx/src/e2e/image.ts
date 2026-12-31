// The nightly check of the images of @zukhruf/nx (packages/nx ADR 0020): the
// generators of this checkout write a workspace, Docker builds the Dockerfile
// that they wrote, and each test asks the running image what a person who
// generated the app would ask it. The `e2e:image` target runs it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setInterval, setTimeout } from 'node:timers/promises';

import { type Tree, parseJson, readJsonFile, updateJson } from '@nx/devkit';
import { DockerTestbed, forLogMessage } from '@testrig/containers';
import { test } from '@testrig/parameterized';
import { Postgres } from '@testrig/postgres';

import { TemporaryFiles } from '@zukhruf/fs';

import authGenerator from '../generators/auth/generator.ts';
import libraryGenerator from '../generators/library/generator.ts';
import nodeAppGenerator from '../generators/node-app/generator.ts';
import pairGenerator from '../generators/pair/generator.ts';
import prismaGenerator from '../generators/prisma/generator.ts';
import reactAppGenerator from '../generators/react-app/generator.ts';
import { generatorTree } from '../testing/generator-tree.ts';
import { latestVersion, read, step } from './generated-workspace.ts';

const testbed = new DockerTestbed({ environment: process.env });
const docker = await testbed.client();

/**
 * The @zukhruf packages of both apps. The generators name the version of this
 * checkout's manifest, which npm does not have for each package.
 */
const version = await latestVersion(tmpdir());

/** The commit that a build names in BUILD_SHA. One value, so a second run finds the layers of the first. */
const commit = 'c0ffee254729296a45a3885639ac7e10f9d54979';
/** The port of the container, which --port of node-app does not move. */
const port = 3000;

const started = {
  until: forLogMessage('"event":"server.started"'),
  timeout: 60_000,
};

const bundle = 'apps/backend/dist/server.js';
const source = 'apps/backend/src/server.ts';
const onNode = {
  runtime: 'node',
  executable: '/usr/local/bin/node',
  buildArguments: [],
};
/** What the image of each `--bundler` runs, and the runtimes that it runs on. */
const serverBuilds = [
  { bundler: 'esbuild', runs: bundle, hasNot: source, images: [onNode] },
  {
    bundler: 'none',
    runs: source,
    hasNot: bundle,
    images: [
      onNode,
      {
        runtime: 'bun',
        executable: '/usr/local/bin/bun',
        buildArguments: ['--build-arg=RUNTIME=oven/bun:alpine'],
      },
    ],
  },
] as const;

/** Writes the workspace of the Tree to a folder and installs it, as a person has it after the generators. */
async function writeWorkspace(tree: Tree) {
  const files: Record<string, string | Uint8Array> = {};
  for (const { type, path, content } of tree.listChanges()) {
    if (type === 'DELETE' || content === null) continue;
    files[path] = path.endsWith('package.json')
      ? content
          .toString()
          .replaceAll(/("@zukhruf\/[^"]+": )"[^"]+"/g, `$1"${version}"`)
      : content;
  }
  await using resources = new AsyncDisposableStack();
  const folder = resources.use(
    await new TemporaryFiles().directory('zukhruf-nx-image-', { files }),
  );
  await step('Install the dependencies', 'npm', ['install'], folder.path);
  await step('Sync the workspace', 'npx', ['nx', 'sync'], folder.path);
  const owned = resources.move();
  return {
    root: folder.path,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** Builds the Dockerfile of apps/backend. Disposal removes the image. */
async function buildImage(root: string, ...options: string[]) {
  const tag = `zukhruf-nx-image:${randomUUID()}`;
  const { Labels: labels } = await testbed.defaults();
  await step(
    'Build the image',
    'docker',
    [
      'build',
      '--file=apps/backend/Dockerfile',
      `--tag=${tag}`,
      // The reaper removes the image when this process is killed.
      ...Object.entries(labels).map(
        ([key, value]) => `--label=${key}=${value}`,
      ),
      ...options,
      '.',
    ],
    root,
  );
  return {
    tag,
    [Symbol.asyncDispose]: () => docker.images.remove(tag, { force: true }),
  };
}

/** Pushes an image to a registry of its own, because production pulls the image on each start. Disposal removes the registry and the new tag. */
async function publishImage(image: string) {
  await using resources = new AsyncDisposableStack();
  const registry = resources.use(
    await testbed.serve(
      { Image: 'registry:3' },
      {
        internalPort: 5000,
        wait: { until: forLogMessage('listening on'), timeout: 60_000 },
      },
    ),
  );
  const tag = `${registry.host}:${registry.port}/${image}`;
  await step('Name the image', 'docker', ['tag', image, tag], tmpdir());
  resources.defer(() => docker.images.remove(tag, { force: true }));
  await step('Push the image', 'docker', ['push', tag], tmpdir());
  const owned = resources.move();
  return { tag, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

/** Starts the service `backend` of the compose.yml in `folder`, with the command of Dokploy. Disposal removes the stack. */
async function startService(folder: string, ...down: string[]) {
  const compose = ['compose', `--project-name=zukhruf-nx-${randomUUID()}`];
  await using resources = new AsyncDisposableStack();
  resources.defer(() =>
    step(
      'Remove the stack',
      'docker',
      [...compose, 'down', '--volumes', ...down],
      folder,
    ),
  );
  await step(
    'Start the service',
    'docker',
    [
      ...compose,
      '--env-file=.env',
      'up',
      '--detach',
      '--build',
      '--remove-orphans',
    ],
    folder,
  );
  const address = await read(
    'docker',
    [...compose, 'port', 'backend', String(port)],
    folder,
  );
  const owned = resources.move();
  return {
    origin: `http://${address.trim()}`,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** The answer of the health route, once the server listens. */
async function health(origin: string): Promise<unknown> {
  const signal = AbortSignal.timeout(started.timeout);
  for await (const _ of setInterval(500, undefined, { signal })) {
    const response = await fetch(`${origin}/api/healthz`).catch(
      (error: unknown) => {
        // The port is open before the server listens.
        if (error instanceof TypeError) return undefined;
        throw error;
      },
    );
    if (response?.ok === true) return response.json();
  }
  return undefined;
}

/** The versions of an npm package in the lockfile of a workspace. */
function lockedVersions(root: string, name: string): string[] {
  const { packages } = readJsonFile<{
    packages: Record<string, { version?: string }>;
  }>(join(root, 'package-lock.json'));
  return Object.entries(packages).flatMap(([path, { version }]) =>
    path.endsWith(`node_modules/${name}`) && version !== undefined
      ? [version]
      : [],
  );
}

/** An address that refuses at once, for a server whose telemetry no test reads. */
const noCollector = 'OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:2';

const toStdout = { receivers: ['otlp'], exporters: ['file'] };

/** A receiver of OTLP over HTTP on port 4318 that writes each batch, JSON or protobuf, as one line of JSON. It holds lines back until it stops. */
const printingReceiver = {
  Image: 'otel/opentelemetry-collector-contrib:latest',
  // Only root may open the stdout of a container by its path.
  User: '0',
  Cmd: [
    // JSON is YAML too.
    `--config=yaml:${JSON.stringify({
      receivers: {
        otlp: { protocols: { http: { endpoint: '0.0.0.0:4318' } } },
      },
      exporters: { file: { path: '/dev/stdout' } },
      service: {
        pipelines: { traces: toStdout, logs: toStdout, metrics: toStdout },
      },
    })}`,
  ],
  started: 'Everything is ready',
};

/** A receiver on port 4318 that answers each request with 401. */
const refusingReceiver = {
  Image: 'node:lts-alpine',
  Cmd: [
    'node',
    '--eval',
    `require('node:http').createServer((request, response) => {
  request.resume();
  response.writeHead(401, { 'content-type': 'application/json' }).end('{}');
}).listen(4318, () => console.log('receiver.started'));
`,
  ],
  started: 'receiver.started',
};

/** A server that sends its telemetry to a receiver. */
async function serveTraced(
  image: string,
  {
    started: ready,
    ...container
  }: typeof printingReceiver | typeof refusingReceiver,
) {
  await using resources = new AsyncDisposableStack();
  const network = resources.use(
    await docker.networks.create({
      Name: `zukhruf-nx-image-${randomUUID()}`,
      ...(await testbed.defaults()),
    }),
  );
  const receiver = resources.use(
    await testbed.start(container, {
      wait: { until: forLogMessage(ready), timeout: 60_000 },
    }),
  );
  await network.connect(receiver, { Aliases: ['collector'] });
  const server = resources.use(
    await testbed.serve(
      {
        Image: image,
        Env: [
          'DEPLOYMENT_ENVIRONMENT=test',
          'OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318',
        ],
        HostConfig: { NetworkMode: network.id },
      },
      { internalPort: port, wait: started },
    ),
  );
  const owned = resources.move();
  return {
    server,
    receiver,
    origin: `http://${server.host}:${server.port}`,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** The parts of an OTLP request that the tests read. One of logs has no spans. */
interface TraceRequest {
  resourceSpans?: {
    scopeSpans: {
      spans: {
        name: string;
        kind: number;
        traceId: string;
        spanId: string;
        /** The code 2 is an error. */
        status: { code?: number };
        attributes: { key: string; value: { stringValue?: string } }[];
      }[];
    }[];
  }[];
}

/** The lines of a log that are a JSON object. */
const jsonLines = (output: string) =>
  output.split('\n').filter((line) => line.startsWith('{'));

void test.each(serverBuilds, ({ bundler, runs, hasNot, images }) =>
  test(`--bundler=${bundler}: the image of a node-app that imports a workspace library, whose npm package has another version at the root`, async (t) => {
    const tree = generatorTree();
    await nodeAppGenerator(tree, { directory: 'apps/backend', bundler });
    await libraryGenerator(tree, {
      importPath: '@acme/durations',
      visibility: 'private',
      description: 'Durations as a person reads them.',
    });

    // From here to writeWorkspace, the person's own code: a library on an npm
    // package, and two routes of the app, one of which throws.
    const npmPackage = { 'pretty-ms': '10.0.0' };
    tree.write(
      'packages/durations/src/index.ts',
      `import prettyMilliseconds from 'pretty-ms';

export function readable(milliseconds: number): string {
  return prettyMilliseconds(milliseconds);
}
`,
    );
    // A bundled app declares the npm packages of a library that it imports, and
    // any other app the library (manifest/dependency-checks of @zukhruf/eslint).
    const declared = {
      'packages/durations': npmPackage,
      'apps/backend':
        bundler === 'none' ? { '@acme/durations': '*' } : npmPackage,
    };
    for (const [project, dependencies] of Object.entries(declared)) {
      updateJson(
        tree,
        `${project}/package.json`,
        (manifest: { dependencies?: Record<string, string> }) => ({
          ...manifest,
          dependencies: { ...manifest.dependencies, ...dependencies },
        }),
      );
    }
    tree.write(
      'apps/backend/src/routes/duration.route.ts',
      `import { readable } from '@acme/durations';
import type { Hono } from 'hono';

export default function (router: Hono): void {
  router.get('/duration', (c) => c.text(readable(999.9999999999999)));
}
`,
    );
    tree.write(
      'apps/backend/src/routes/broken.route.ts',
      `import type { Hono } from 'hono';

export default function (router: Hono): void {
  router.get('/broken', () => {
    throw new Error('The route is broken');
  });
}
`,
    );
    const app = tree.read('apps/backend/src/app.ts', 'utf-8') ?? '';
    const routes = "import('./routes/healthz.route.ts')";
    assert.ok(app.includes(routes), 'app.ts of node-app lists its routes');
    tree.write(
      'apps/backend/src/app.ts',
      app.replace(
        routes,
        `${routes}, import('./routes/duration.route.ts'), import('./routes/broken.route.ts')`,
      ),
    );

    const switches = tree.read('.env', 'utf-8') ?? '';
    // Any free port, so the test runs beside another stack.
    tree.write(
      '.env',
      switches.replace(/^BACKEND_PORT=\d+$/m, 'BACKEND_PORT=0'),
    );

    await using workspace = await writeWorkspace(tree);
    const versions = lockedVersions(workspace.root, 'pretty-ms');
    assert.ok(
      versions.includes('10.0.0') && new Set(versions).size === 2,
      `The lockfile must hold pretty-ms 10.0.0 and one other version, or this test no longer covers #10017. It holds ${versions.join(', ')}: take a package that another one still installs at an older version.`,
    );

    await t.test(
      'its service in compose.yml runs the source with the .env of a laptop, although the source has a type error',
      async () => {
        const wrong = join(workspace.root, 'apps/backend/src/wrong.ts');
        await writeFile(wrong, "export const wrong: number = 'text';\n");
        try {
          await using service = await startService(workspace.root, '--rmi=all');

          // The stage of a laptop has no BUILD_SHA, and the image of none has the default.
          assert.deepEqual(await health(service.origin), {
            status: 'ok',
            sha: bundler === 'esbuild' ? null : 'local',
          });
        } finally {
          await rm(wrong);
        }
      },
    );

    for (const { runtime, executable, buildArguments } of images) {
      await t.test(`on ${runtime}`, async (t) => {
        await t.test(
          'built with no BUILD_SHA, it stops at the start with exit code 1 and its log names BUILD_SHA',
          async () => {
            await using image = await buildImage(
              workspace.root,
              ...buildArguments,
            );
            await using container = await testbed.start({
              Image: image.tag,
              Env: ['DEPLOYMENT_ENVIRONMENT=test', noCollector],
            });

            const stopped = await Promise.race([
              container.wait(),
              setTimeout(30_000, undefined, { ref: false }),
            ]);

            const { output } = await container.logs();
            assert.ok(stopped, `The server still runs after 30 s:\n${output}`);
            assert.equal(stopped.StatusCode, 1, output);
            assert.match(output, /BUILD_SHA/);
          },
        );

        await using image = await buildImage(
          workspace.root,
          `--build-arg=BUILD_SHA=${commit}`,
          ...buildArguments,
        );
        const serve = () =>
          testbed.serve(
            {
              Image: image.tag,
              Env: ['DEPLOYMENT_ENVIRONMENT=test', noCollector],
            },
            { internalPort: port, wait: started },
          );

        await t.test(
          'GET /api/healthz on the port of the container answers 200 with the commit of the build',
          async () => {
            await using server = await serve();

            const response = await fetch(
              `http://${server.host}:${server.port}/api/healthz`,
            );

            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), {
              status: 'ok',
              sha: commit,
            });
          },
        );

        await t.test(
          'a request that calls the workspace library gets the answer of the version that the library declares',
          async () => {
            await using server = await serve();

            const response = await fetch(
              `http://${server.host}:${server.port}/api/duration`,
            );

            // pretty-ms 9 answers 999ms.
            assert.equal(await response.text(), '1s');
            assert.equal(response.status, 200);
          },
        );

        await t.test(
          `process 1 runs ${runs} on ${runtime} as the user 1000, and the image has no ${hasNot}`,
          async () => {
            await using server = await serve();

            const { stdout } = await server.container.exec({
              Cmd: [
                'sh',
                '-c',
                'tr "\\0" "\\n" < /proc/1/cmdline; readlink /proc/1/exe; id -u',
              ],
            });
            const absent = await server.container.exec({ Cmd: ['ls', hasNot] });

            const lines = stdout.trim().split('\n');
            assert.ok(lines.includes(runs), `Process 1 runs ${stdout}`);
            assert.deepEqual(lines.slice(-2), [executable, '1000']);
            assert.notEqual(absent.exitCode, 0, absent.stdout);
          },
        );

        await t.test(
          'its service pulls the image and starts in a folder that has only compose.yml and .env',
          async () => {
            await using published = await publishImage(image.tag);
            await using folder = await new TemporaryFiles().directory(
              'zukhruf-nx-image-',
              {
                files: {
                  'compose.yml': tree.read('compose.yml', 'utf-8') ?? '',
                  '.env': `COMPOSE_PROFILES=backend
BACKEND_IMAGE=${published.tag}
BACKEND_ENV_FILE=.env
DEPLOYMENT_ENVIRONMENT=test
${noCollector}
`,
                },
              },
            );

            await using service = await startService(folder.path);

            assert.deepEqual(await health(service.origin), {
              status: 'ok',
              sha: commit,
            });
          },
        );

        await t.test('Docker reports the container as healthy', async () => {
          await using server = await serve();
          const { Healthcheck } =
            (await server.container.inspect()).Config ?? {};
          assert.ok(Healthcheck, 'The image has a health check');

          for await (const _ of setInterval(1000)) {
            const health = (await server.container.inspect()).State?.Health;
            if (health?.Status === 'starting') continue;
            assert.equal(health?.Status, 'healthy');
            break;
          }
        });

        await t.test(
          'docker stop ends the server with exit code 143, the SIGTERM of a PID 1, within the grace time',
          async () => {
            await using server = await serve();

            await server.container.stop();

            const { State } = await server.container.inspect();
            const { output } = await server.container.logs();
            // 137 is the SIGKILL of Docker after the grace time.
            assert.equal(State?.ExitCode, 143, output);
          },
        );

        await t.test(
          'a request gives one server span with the name of its route and no query, whose ids its log event holds, the health route gives none, and the span of a failed request holds no text of its error',
          async () => {
            await using traced = await serveTraced(image.tag, printingReceiver);

            await fetch(`${traced.origin}/api/healthz`);
            await fetch(`${traced.origin}/api/duration?token=secret`);
            await fetch(`${traced.origin}/api/broken`);

            // A stopped server has sent all of its spans.
            await traced.server.container.stop();
            await traced.receiver.stop();
            const received = await traced.receiver.logs();
            const { output, stdout } = await traced.server.container.logs();
            // Not `output`: Docker cuts a long line of stdout into parts of 16 KB,
            // and a line of stderr can come between two of them.
            const spans = jsonLines(received.stdout)
              .map((line) => parseJson<TraceRequest>(line))
              .flatMap(({ resourceSpans = [] }) => resourceSpans)
              .flatMap(({ scopeSpans }) => scopeSpans)
              .flatMap(({ spans }) => spans);
            assert.deepEqual(
              spans.map(({ name }) => name),
              ['GET /api/duration', 'GET /api/broken'],
              output,
            );
            const [span, failed] = spans;
            assert.ok(span);
            assert.equal(failed?.status.code, 2);
            // Only the spans: the log goes to the same receiver with the whole error.
            assert.doesNotMatch(JSON.stringify(spans), /The route is broken/);
            // 2 is SPAN_KIND_SERVER.
            assert.equal(span.kind, 2);
            assert.equal(
              span.attributes.find(({ key }) => key === 'url.full')?.value
                .stringValue,
              traced.origin,
            );
            assert.doesNotMatch(received.output, /secret/);
            const events = jsonLines(stdout)
              .map((line) =>
                parseJson<{ path?: string; traceId?: string; spanId?: string }>(
                  line,
                ),
              )
              .filter(({ path }) => path === '/api/duration')
              .map(({ traceId, spanId }) => ({ traceId, spanId }));
            assert.deepEqual(events, [
              { traceId: span.traceId, spanId: span.spanId },
            ]);
          },
        );

        await t.test(
          'docker stop ends the server with exit code 143 when the receiver refuses its spans with 401',
          async () => {
            await using traced = await serveTraced(image.tag, refusingReceiver);
            await fetch(`${traced.origin}/api/duration`);

            await traced.server.container.stop();

            const { State } = await traced.server.container.inspect();
            const { output } = await traced.server.container.logs();
            assert.match(output, /"event":"telemetry\.shutdown\.failed"/);
            assert.equal(State?.ExitCode, 143, output);
          },
        );

        await t.test(
          'an error thrown in a route names the .ts file and the line in the log',
          async () => {
            await using server = await serve();

            const response = await fetch(
              `http://${server.host}:${server.port}/api/broken`,
            );

            assert.equal(response.status, 500);
            // A stopped server has written all of its log.
            await server.container.stop();
            const { output } = await server.container.logs();
            assert.match(output, /src\/routes\/broken\.route\.ts:5:/);
          },
        );
      });
    }
  }),
);

void test.each(serverBuilds, ({ bundler, images }) =>
  test(`--bundler=${bundler}: the image of a node-app with a web app, a database and sign-in`, async (t) => {
    const tree = generatorTree();
    await nodeAppGenerator(tree, { directory: 'apps/backend', bundler });
    await reactAppGenerator(tree, { directory: 'apps/web' });
    await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
    await prismaGenerator(tree, {
      directory: 'packages/db',
      backend: 'apps/backend',
    });
    await authGenerator(tree, {
      backend: 'apps/backend',
      db: 'packages/db',
      web: 'apps/web',
    });
    await using workspace = await writeWorkspace(tree);
    // `nx g @zukhruf/nx:auth` runs it after its install.
    await step(
      'Write the models of better-auth',
      'npx',
      ['nx', 'run', '@acme/backend:auth:generate'],
      workspace.root,
    );
    await using network = await docker.networks.create({
      Name: `zukhruf-nx-image-${randomUUID()}`,
      ...(await testbed.defaults()),
    });
    await using database = await new Postgres({
      environment: process.env,
    }).start();
    const postgres = await docker.containers.find(database.containerId);
    assert.ok(postgres);
    await network.connect(postgres, { Aliases: ['postgres'] });
    const connection = new URL(database.connectionString);
    connection.hostname = 'postgres';
    connection.port = '5432';
    for (const { runtime, buildArguments } of images) {
      await t.test(`on ${runtime}`, async (t) => {
        await using image = await buildImage(
          workspace.root,
          `--build-arg=BUILD_SHA=${commit}`,
          ...buildArguments,
        );
        const serve = () =>
          testbed.serve(
            {
              Image: image.tag,
              Env: [
                'DEPLOYMENT_ENVIRONMENT=test',
                noCollector,
                `CONNECTION_STRING=${connection.href}`,
                'BETTER_AUTH_SECRET=a-secret-that-signs-only-the-cookies-of-a-test',
                'BETTER_AUTH_URL=http://localhost',
                'ALLOWED_ORIGINS=http://localhost',
              ],
              HostConfig: { NetworkMode: network.id },
            },
            { internalPort: port, wait: started },
          );

        await t.test(
          'it serves the page of the web app and its script',
          async () => {
            await using server = await serve();
            const origin = `http://${server.host}:${server.port}`;

            const page = await fetch(origin);

            const html = await page.text();
            assert.equal(page.status, 200, html);
            const script = /<script[^>]* src="([^"]+)"/.exec(html)?.[1];
            if (script === undefined)
              throw new Error(`The page names no script:\n${html}`);
            const response = await fetch(new URL(script, origin));
            assert.equal(response.status, 200, `GET ${script}`);
            assert.match(
              response.headers.get('content-type') ?? '',
              /javascript/,
            );
          },
        );

        await t.test(
          'the server starts on its Postgres, and a route of better-auth answers',
          async () => {
            await using server = await serve();

            const response = await fetch(
              `http://${server.host}:${server.port}/api/auth/ok`,
            );

            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { ok: true });
          },
        );
      });
    }
  }),
);
