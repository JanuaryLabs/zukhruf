// The content of each file that node-app writes into the project. Each is a
// string in a .ts module, so tsc puts it in dist with no copy step (ADR 0009).

export function eslintConfig(rootOffset: string): string {
  return `import zukhruf from '@zukhruf/eslint';

import baseConfig, { modernNodeRecommended } from '${rootOffset}eslint.config.mjs';

export default [
  ...baseConfig,
  ...zukhruf.configs['hono'],
  ...modernNodeRecommended,
  { settings: { env: { startupFile: 'src/env.ts' } } },
];
`;
}

/**
 * The type-check-only tsconfig of sdk-it.config.ts and openapi.ts: they are
 * outside src, so this tsconfig is what type-checks them, and the project's
 * tsconfig.json references it (ADR 0022).
 */
export function scriptsTsconfig(rootOffset: string) {
  return {
    extends: `${rootOffset}tsconfig.base.json`,
    compilerOptions: {
      outDir: 'out-tsc/scripts',
      rootDir: '.',
      tsBuildInfoFile: 'out-tsc/tsconfig.scripts.tsbuildinfo',
      types: ['node'],
    },
    include: ['openapi.ts', 'sdk-it.config.ts'],
  };
}

export const appTs = `import { requestLogging } from '@zukhruf/evlog/hono';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { contextStorage } from 'hono/context-storage';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';

import { config } from './logging.ts';

const app = new Hono();

app.use(
  // requestLogging() and the \`output\` helpers of @sdk-it/hono/runtime read
  // the request through the context storage.
  contextStorage(),
  requestLogging(config),
  // A browser origin gets CORS only when ALLOWED_ORIGINS lists it, in every
  // setup.
  cors({
    origin: (origin) => {
      // A request with no Origin header (a health check, a server call) needs
      // no CORS and never reads ALLOWED_ORIGINS.
      if (!origin) return '';
      const allowed = process.env.ALLOWED_ORIGINS.split(',');
      return allowed.map((entry) => entry.trim()).includes(origin)
        ? origin
        : '';
    },
    credentials: true,
  }),
);

app.use('/api/*', compress());

// Route modules register on the /api base path. Add new modules to this list;
// sdk-it documents each route that passes \`validate\` or \`openapi\` of
// @sdk-it/hono/runtime.
for await (const route of [import('./routes/healthz.route.ts')]) {
  route.default(app.basePath('/api'));
}

app.notFound((c) =>
  c.json(
    {
      error: 'Not Found',
      cause: {
        code: 'api/not-found',
        detail: 'The requested resource was not found',
        instance: c.req.path,
      },
    },
    404,
  ),
);

// requestLogging() logs the error that reaches here, its cause included, and
// sets the level from the status.
app.onError((error, c) => {
  if (error instanceof HTTPException) {
    return c.json({ error: error.message, cause: error.cause }, error.status);
  }
  // The log has the error; the response never carries it.
  return c.json(
    {
      error: 'Internal Server Error',
      cause: { code: 'api/internal', detail: 'Unexpected error' },
    },
    500,
  );
});

export default app;
`;

export const appTestTs = `import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startServer } from './testing/server.ts';

test('answers the health check on the API base path, with no build sha outside an image', async (t) => {
  await using server = await startServer({ signal: t.signal });

  const response = await fetch(\`\${server.url}/api/healthz\`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', sha: null });
});

test('rejects unknown API routes with a JSON cause', async (t) => {
  await using server = await startServer({ signal: t.signal });

  const response = await fetch(\`\${server.url}/api/nope\`);

  assert.equal(response.status, 404);
  const body: unknown = await response.json();
  assert.ok(typeof body === 'object' && body !== null && 'cause' in body);
});
`;

/** The line of the harness above which a generator starts a service that the server needs. */
export const harnessServerMarker = `  const server = resources.use(\n`;

/** The line of the harness below which a generator adds a value that env.ts requires. */
export const harnessEnvMarker = `        HOST: '127.0.0.1',\n`;

/**
 * The harness of the black-box tests: they reach the app only over HTTP, as
 * tests/no-app-code-import and tests/no-backing-service-import of
 * @zukhruf/eslint ask. The prisma and auth generators add what they make
 * env.ts require.
 */
export const testingServerTs = `import { join } from 'node:path';

import { NodeCommand } from '@zukhruf/process';
import z from 'zod';

/** The log line of server.ts once it listens. */
const STARTED = /"event":"server\\.started"/;
const startedEvent = z.object({ port: z.number() });

async function listeningPort(lines: AsyncIterable<string>): Promise<number> {
  for await (const line of lines) {
    if (STARTED.test(line)) return startedEvent.parse(JSON.parse(line)).port;
  }
  throw new Error('The server logged no server.started event.');
}

/** Starts src/server.ts in a process of its own, on a free port of 127.0.0.1. */
export async function startServer({ signal }: { signal: AbortSignal }) {
  await using resources = new AsyncDisposableStack();
${harnessServerMarker}    await new NodeCommand("import './src/server.ts';", {
      name: 'server',
      cwd: join(import.meta.dirname, '../..'),
      // The process gets only these values: no .env and no shell variable.
      env: {
        NODE_ENV: 'production',
        DEPLOYMENT_ENVIRONMENT: 'test',
        ALLOWED_ORIGINS: 'http://localhost',
        PORT: '0',
${harnessEnvMarker}      },
      clock: globalThis,
    }).start({ ready: { line: STARTED }, signal }),
  );
  const port = await listeningPort(server.process.lines());
  const owned = resources.move();
  return {
    url: \`http://127.0.0.1:\${String(port)}\`,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}
`;

export function envTs(port: number): string {
  return `import z from 'zod';

import { flushLogs, log } from './logging.ts';

const env = z.object({
  PORT: z.string().optional().default('${port}'),
  // The bind address: 127.0.0.1 in .env, 0.0.0.0 in the image.
  HOST: z.string().min(1),
  // Kept a string: process.env stays string-valued so the ProcessEnv
  // augmentation below remains compatible with every Node API typed against
  // it (child_process env, etc.). Parse lists at the use site.
  ALLOWED_ORIGINS: z.string().default(''),
  // The commit the image was built from (the BUILD_SHA build arg of the
  // Dockerfile). /api/healthz reports it, so a deploy can tell the new
  // container from the old one. A process that is not an image has none.
  BUILD_SHA: z.string().min(1).optional(),
  // logging.ts reads these three, and BUILD_SHA, before this check runs. The
  // environment on each log event, which evlog would otherwise take from the
  // Node environment, production in every setup (ADR 0016). The folder of the
  // log files (unset: no file), and \`true\` for readable logs (unset: JSON
  // lines).
  DEPLOYMENT_ENVIRONMENT: z.enum(['local', 'test', 'production']),
  LOG_DIR: z.string().min(1).optional(),
  LOG_PRETTY: z.enum(['true', 'false']).optional(),
});

const parsed = env.safeParse(process.env);
if (!parsed.success) {
  log.error({
    event: 'environment.validation.failed',
    message:
      'Please check that all required environment variables are correctly set.',
    error: parsed.error,
  });
  await flushLogs();
  process.exit(1);
}
// Reassigning process.env to a plain object keeps the parsed (non-string)
// values intact; Node would stringify anything assigned to the real one.
process.env = Object.assign({}, process.env, parsed.data);

declare global {
  namespace NodeJS {
    interface ProcessEnv extends z.infer<typeof env> {}
  }
}
`;
}

export function loggingTs(name: string): string {
  return `import { FileSink, serverPreset } from '@zukhruf/evlog';
import { defineEvlog, initLogger, log, toLoggerConfig } from 'evlog';

// This module is imported by env.ts (to report validation failures), so it
// runs before the environment is validated and reads the raw variables. The
// log files go to LOG_DIR when it is set.
const logDir = process.env.LOG_DIR;
const file =
  logDir === undefined
    ? undefined
    : new FileSink({
        directory: logDir,
        maxFiles: 7,
        maxBytesPerFile: 10 * 1024 * 1024,
      });

// serverPreset() sets the level from the status and redacts secrets.
export const config = defineEvlog({
  extends: serverPreset(),
  service: '${name}',
  env: {
    environment: process.env.DEPLOYMENT_ENVIRONMENT,
    commitHash: process.env.BUILD_SHA,
    // evlog gives it to an error tracker as the release.
    version: process.env.BUILD_SHA,
  },
  // Readable logs when LOG_PRETTY is true, JSON lines otherwise.
  pretty: process.env.LOG_PRETTY === 'true',
  plugins: file === undefined ? [] : [file.plugin()],
  // evlog globs: \`*\` stops at \`/\`, \`**\` crosses it.
  exclude: ['/api/healthz', '/assets/**'],
});

initLogger(toLoggerConfig(config));

// A warning of Node or of a package, such as the logs that a sink dropped.
// NODE_NO_WARNINGS=1, in serve and in the image, stops Node's own line on
// stderr, which is not JSON.
process.on('warning', (warning) => {
  log.warn({ event: 'process.warning', error: warning });
});

export async function flushLogs(): Promise<void> {
  await file?.flush();
}

export { log } from 'evlog';
`;
}

export const healthzRouteTs = `import { validate } from '@sdk-it/hono/runtime';
import type { Hono } from 'hono';

// sdk-it documents this route from the JSDoc block directly above the
// statement.
export default function (router: Hono): void {
  /**
   * @openapi getHealthz
   * @tags health
   * @description Report whether the API is up, and the commit it was built from.
   */
  router.get(
    '/healthz',
    validate(() => ({})),
    async (c) => {
      return c.json({ status: 'ok', sha: process.env.BUILD_SHA ?? null });
    },
  );
}
`;

/**
 * The lines of server.ts that record a crash, above createTerminus. The
 * generator writes them, and a migration adds them to a server.ts that has
 * none.
 */
export const crashRecord = `// A crash ends the process through the drain of SIGTERM. useExit0 makes
// terminus exit 0 after the drain, which a supervisor reads as a clean stop,
// so onShutdown throws the crash and terminus exits 1. useExit0 stays: the
// image runs node as PID 1, which ignores a SIGTERM that terminus re-raises.
const crashed = new AbortController();
`;

/** The terminus option that turns a recorded crash into exit 1. */
export const onShutdownOption = `async onShutdown() {
    crashed.signal.throwIfAborted();
  },
`;

/**
 * The entry of the backend. Its header names the serve target that
 * @nx/js/node infers, `node --watch src/server.ts`: Node runs the TypeScript
 * itself, so serve needs no tsx (#9834).
 */
export const serverTs = `#!/usr/bin/env node
// @nx-target-name: serve
import './startup.ts';

import { createTerminus } from '@godaddy/terminus';
import { serve } from '@hono/node-server';

import app from './app.ts';
import { flushLogs, log } from './logging.ts';

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
// HOST is required (env.ts). .env binds 127.0.0.1: the dual-stack wildcard
// leaves the IPv4 address free for a stray local server to capture proxy
// traffic. The image binds 0.0.0.0.
const hostname = process.env.HOST;

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  log.info({
    event: 'server.started',
    port: info.port,
    address: info.address,
  });
});

${crashRecord}
// terminus answers /healthz before Hono sees the request and turns SIGTERM
// into a drained shutdown.
createTerminus(server, {
  healthChecks: { '/healthz': async () => ({ status: 'ok' }) },
  async onSignal() {
    log.info({ event: 'server.shutdown.started' });
    await flushLogs();
  },
  ${onShutdownOption}  useExit0: true,
});

process.on('uncaughtException', (error) => {
  log.error({ event: 'server.uncaught-exception', error });
  crashed.abort(error);
  process.kill(process.pid, 'SIGTERM');
});

process.on('unhandledRejection', (reason) => {
  log.error({ event: 'server.unhandled-rejection', error: reason });
  crashed.abort(reason);
  process.kill(process.pid, 'SIGTERM');
});
`;

export const startupTs = `import './env.ts';

// Boot module: connect stores, run migrations, and start queues or workers here
// before the app serves. Empty until the product needs it.
export {};
`;

/**
 * The lines of .env.example that set the environment on each log event. The
 * generator ends the file with them, and a migration adds them to a file
 * that has no DEPLOYMENT_ENVIRONMENT.
 */
export const deploymentEnvironmentEntry = `# The environment on each log event: local, test or production.
DEPLOYMENT_ENVIRONMENT=local
`;

export function envExample(port: number, name: string): string {
  return `# Copy to \`.env\` (gitignored). Nx loads this project's \`.env\`, \`.env.<target>\`
# and \`.env.<target>.<configuration>\` into every task it runs here, so
# \`nx run <project>:serve\` needs no dotenv.
# Every setup runs under production; no code reads NODE_ENV (ADR 0016).
NODE_ENV=production
PORT=${port}
# Bind address, required. 127.0.0.1, so portless and the web dev proxy always
# reach the server; the image binds 0.0.0.0.
HOST=127.0.0.1
# Comma-separated browser origins allowed to call the API (CORS).
ALLOWED_ORIGINS=
# The folder of the log files. Unset writes no log file.
LOG_DIR=.evlog/logs/${name}
# true prints readable logs; unset prints JSON lines.
LOG_PRETTY=true
${deploymentEnvironmentEntry}`;
}

export interface DockerfileOptions {
  projectRoot: string;
  projectName: string;
  port: number;
  /** The `workspaces` of the root package.json: npm ci reads the manifest of each. */
  workspaces: string[];
  /** The paired web app, whose build the image serves. */
  spa?: { projectName: string; projectRoot: string };
}

export function dockerfile(options: DockerfileOptions): string {
  const { projectRoot, projectName, port, workspaces, spa } = options;
  const manifests = workspaces
    .map((workspace) => `${workspace.replace(/\/+$/, '')}/package.json`)
    .join(' ');
  const buildProjects = spa ? `${projectName},${spa.projectName}` : projectName;
  const spaCopy = spa
    ? `COPY --from=build /workspace/${spa.projectRoot}/dist ./${spa.projectRoot}/dist\n`
    : '';
  // The backend serves the web build that UI_ROOT names (pair).
  const uiRoot = spa ? ` UI_ROOT=/app/${spa.projectRoot}/dist` : '';
  return `# syntax=docker/dockerfile:1
# @zukhruf/nx:node-app writes this file, and @zukhruf/nx:pair writes it again.
# Build from the workspace root: \`nx run ${projectName}:docker:build\`.

FROM node:lts-alpine AS build
ENV NX_DAEMON=false
# The lockfile is the latest npm's; the image's bundled npm can be older and
# resolve peer ranges differently, so it must not decide the tree.
RUN npm install -g npm@latest
WORKDIR /workspace
# npm ci reads only the lockfile, the root manifest, its .npmrc and the
# manifest of each workspace, so a change to any other file reuses the
# installed layer. The manifests are the \`workspaces\` of package.json when
# the generator ran: a new workspace needs its manifest here.
COPY package-lock.json package.json .npmrc ./
COPY --parents ${manifests} ./
RUN npm ci --ignore-scripts
# .dockerignore keeps node_modules, dist, .nx, .git, .env* and generated
# sdk-it output out of the context.
COPY . .
RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects ${buildProjects} \\
 && npx nx run ${projectName}:prune-lockfile

FROM node:lts-alpine AS runtime
# The commit this image is built from; /api/healthz reports it. docker:build
# passes it, and an image built without it does not start (env.ts).
ARG BUILD_SHA
ENV NODE_ENV=production HOST=0.0.0.0 PORT=${port} BUILD_SHA=$BUILD_SHA${uiRoot}
# logging.ts logs each warning as JSON; Node prints no line of its own.
ENV NODE_NO_WARNINGS=1
RUN npm install -g npm@latest
WORKDIR /app
# prune-lockfile writes the runtime manifest (type: module, runtime deps only)
# and a lockfile reduced to that closure.
COPY --from=build /workspace/${projectRoot}/dist/package.json /workspace/${projectRoot}/dist/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --from=build /workspace/${projectRoot}/dist ./${projectRoot}/dist
${spaCopy}USER node
EXPOSE ${port}
# No \`\${}\` so /bin/sh never sees a substitution; terminus answers /healthz.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "--enable-source-maps", "${projectRoot}/dist/server.js"]
`;
}

export const dockerignore = `.git
.nx
node_modules
**/node_modules
**/dist
**/out-tsc
**/coverage
**/.env
**/.env.*
**/.sdk-it/src
**/.sdk-it/dist
**/.sdk-it/.project-hash
`;

/**
 * The OpenAPI definition of the backend, as \`sdk-it init\` (0.53.43) writes
 * it: sdk-it analyzes the Hono routes that the tsconfig reaches.
 */
export function openapiTs(name: string): string {
  return `import { defineOpenApi } from '@sdk-it/openapi';

// The solution tsconfig.json lists no files, so the routes are read through
// the app config.
export default defineOpenApi({
  tsconfig: new URL('./tsconfig.app.json', import.meta.url),
  document: {
    openapi: '3.1.0',
    info: { title: '${name}', version: '1.0.0' },
  },
});
`;
}

/**
 * The sdk-it config, as \`sdk-it init\` (0.53.43) writes it. \`name\` is the
 * client's name (\`backend\` exports \`createBackend\`), and the client goes to
 * the default output, ./.sdk-it.
 */
export function sdkItConfig(
  projectName: string,
  name: string,
  packageName: string,
): string {
  return `import { defineConfig } from '@sdk-it/cli';

import openapi from './openapi.ts';

// Project mode: the routes of openapi.ts are analyzed in memory and compiled
// into the ./.sdk-it workspace package (\`nx run ${projectName}:sdk\`).
export default defineConfig({
  openapi,
  name: '${name}',
  packageName: '${packageName}',
});
`;
}

/**
 * The backend's \`build-deps\`, which the client's \`sdk\` runs through
 * \`^build-deps\`: the builds of the backend's dependencies, and their
 * generators, run before sdk-it reads the backend's types. Nx makes a target
 * with no command a no-op.
 */
export const buildDepsTarget = { dependsOn: ['^build'] };

/**
 * The committed stub of the generated client. \`sdk-it generate\` (0.53.43,
 * project mode) keeps an existing package.json and assigns only its own
 * fields into it: name, version 0.0.1, type, main, module, types,
 * \`publishConfig.access\`, the two \`exports\` entries, and the dependencies
 * fast-content-type-parse ^4.0.1 and zod ^4.6.7. A stub with each of those
 * values, and the \`nx\` block that sdk-it never touches, is written back
 * unchanged. With the stub committed,
 * \`npm ci\` links the client on a fresh clone before the first \`sdk\` run, and
 * the client is an Nx library whose \`sdk\` target is its build: consumers reach
 * it through the \`^sdk\` target default. sdk-it reads the api's types, and
 * through them the generated code of the api's dependencies (the Prisma
 * client), but the client imports neither, so the implicit dependency on the
 * api is the edge: \`nx affected\` reaches the client and its consumers, and
 * \`^build-deps\` runs the api's dependency builds, with their generators,
 * before sdk-it. Their \`.ts\` outputs are in the hash. The edge brings no npm
 * package into a consumer manifest: an implicit dependency is order, never an
 * import (\`manifest/dependency-checks\` of @zukhruf/eslint, its ADR 0005).
 */
export function clientManifest(name: string, apiProjectName: string): string {
  const manifest = {
    name,
    version: '0.0.1',
    private: true,
    type: 'module',
    main: './dist/index.js',
    module: './dist/index.js',
    types: './dist/index.d.ts',
    publishConfig: { access: 'public' },
    exports: {
      './package.json': './package.json',
      '.': {
        types: './dist/index.d.ts',
        import: './dist/index.js',
        default: './dist/index.js',
      },
    },
    dependencies: { 'fast-content-type-parse': '^4.0.1', zod: '^4.6.7' },
    nx: {
      projectType: 'library',
      implicitDependencies: [apiProjectName],
      targets: {
        sdk: {
          // Config discovery walks up from cwd to the api's sdk-it.config.ts.
          command: 'sdk-it generate',
          options: {
            cwd: '{projectRoot}',
            env: { NODE_ENV: 'production' },
          },
          cache: true,
          dependsOn: ['^build-deps'],
          inputs: [
            '^production',
            { dependentTasksOutputFiles: '**/*.ts', transitive: true },
            '{workspaceRoot}/package-lock.json',
            '{projectRoot}/package.json',
          ],
          outputs: [
            '{projectRoot}/src',
            '{projectRoot}/dist',
            '{projectRoot}/.project-hash',
          ],
        },
      },
    },
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * A placeholder for the TypeScript sync of Nx and \`tsc --build\`: a consumer
 * gets a project reference to the client, but its types resolve through the
 * package.json exports (dist/index.d.ts). sdk-it keeps an existing
 * tsconfig.json (its own sets noEmit, which \`tsc --build\` refuses) and
 * compiles the client with its own program.
 */
export function clientTsconfig(rootOffset: string): string {
  const tsconfig = {
    extends: `../${rootOffset}tsconfig.base.json`,
    compilerOptions: {
      outDir: 'out-tsc',
      tsBuildInfoFile: 'out-tsc/tsconfig.tsbuildinfo',
    },
    files: [],
    include: [],
  };
  return `${JSON.stringify(tsconfig, null, 2)}\n`;
}
