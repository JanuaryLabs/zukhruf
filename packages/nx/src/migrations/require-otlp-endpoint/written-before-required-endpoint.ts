import { posix } from 'node:path';

import { variablePrefix } from '../../generators/node-app/image/compose-service.ts';
import type { App } from '../../generators/node-app/node-app.ts';
import { imageTagFor } from '../../generators/node-app/project/package-json.ts';

/** The job infra of deploy.yml from the environment that it applies to the last secret of every stack. */
export const applyCall = `      environment: production
      state_file: infra/src/terraform.tfstate
    secrets:
      TF_ENCRYPTION_PASSPHRASE: \${{ secrets.TF_ENCRYPTION_PASSPHRASE }}
      DOKPLOY_API_KEY: \${{ secrets.DOKPLOY_API_KEY }}
      HCLOUD_TOKEN: \${{ secrets.HCLOUD_TOKEN }}
`;

/** What follows `applyCall` with `--registryUser`. */
export const registryTfEnv = `      # The Dokploy registry logs the server in to GHCR with this token.
      TF_ENV: >-
        {"TF_VAR_ghcr_pull_token": \${{ toJSON(secrets.GHCR_PULL_TOKEN) }}}
`;

/** The line of src/env.ts above the variables of the log, as node-app wrote it from 0.8.747 to 0.8.860. */
export const readsThree = `  // logging.ts reads these three, and BUILD_SHA, before this check runs. The
`;

/** The variables of the log in src/env.ts, as node-app wrote them from 0.8.842 to 0.8.860. */
export const loggingVariables = `${readsThree}  // environment on each log event, which evlog would otherwise take from the
  // Node environment, production in every setup (ADR 0016). \`true\` for
  // readable logs (unset: JSON lines).
  DEPLOYMENT_ENVIRONMENT: z.enum(['local', 'test', 'production']),
`;

/** The lines of src/env.ts for a collector that could be unset, as node-app wrote them from 0.8.842 to 0.8.860. */
export const optionalEndpoint = `  // The OTLP collector of the logs and the spans (unset: neither is sent).
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
`;

/** `optionalEndpoint` and the protocol below it. */
export const collectorVariables = `${optionalEndpoint}  // The SDK also takes grpc, over which evlog sends no log.
  OTEL_EXPORTER_OTLP_PROTOCOL: z
    .enum(['http/json', 'http/protobuf'])
    .optional(),
`;

/** The first line of the collector in .env.example, as node-app wrote it from 0.8.842 to 0.8.860. */
export const unsetComment =
  '# The OTLP collector that gets the logs and the spans. Unset sends neither.\n';

/** The lines of .env.example for the collector of compose.yml, as node-app wrote them from 0.8.844 to 0.8.860. */
export const collectorEntryWithUnset = `${unsetComment}# This one is a service of compose.yml: a process of the host does not reach it.
OTEL_EXPORTER_OTLP_ENDPOINT=http://telemetry-collector:4318
`;

/** The record shape of the logs, as node-app wrote it from 0.8.857 to 0.8.860. */
export const recordShapeTs = `          // The defaults of evlog 3: evlog 2.41 without them sends its old shape.
          recordShape: 'compact',
          semanticConventions: true,
`;

/** src/logging.ts as node-app wrote it from 0.8.857 to 0.8.860. */
export function loggingTsWithOptionalEndpoint(name: string): string {
  return `import { setImmediate } from 'node:timers/promises';

import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import { timeout, untilAborted } from '@zukhruf/async';
import { LogsDroppedWarning, RemoteSink, serverPreset } from '@zukhruf/evlog';
import { traceContext } from '@zukhruf/evlog/opentelemetry';
import { defineEvlog, initLogger, log, toLoggerConfig } from 'evlog';
import { createOTLPDrain } from 'evlog/otlp';

// This module is imported by env.ts (to report validation failures), so it
// runs before the environment is validated and reads the raw variables.
export const service = '${name}';

// With no value, evlog takes the Node environment, production in every setup.
const environment =
  'DEPLOYMENT_ENVIRONMENT' in process.env
    ? process.env.DEPLOYMENT_ENVIRONMENT
    : 'unknown';

// The resource of the logs, and in instrumentation.ts of the spans.
export const resourceAttributes = {
  [ATTR_SERVICE_NAME]: service,
  [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: environment,
  ...(process.env.BUILD_SHA !== undefined && {
    [ATTR_SERVICE_VERSION]: process.env.BUILD_SHA,
  }),
};

const otlp =
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT === undefined
    ? undefined
    : new RemoteSink(
        'otlp',
        createOTLPDrain({
${recordShapeTs}          resourceAttributes,
        }),
      );

// serverPreset() sets the level from the status and redacts secrets.
export const config = defineEvlog({
  extends: serverPreset(),
  service,
  env: {
    environment,
    commitHash: process.env.BUILD_SHA,
    // evlog gives it to an error tracker as the release.
    version: process.env.BUILD_SHA,
  },
  // Readable logs when LOG_PRETTY is true, JSON lines otherwise.
  pretty: process.env.LOG_PRETTY === 'true',
  plugins: [traceContext(), ...(otlp === undefined ? [] : [otlp.plugin()])],
  // evlog globs: \`*\` stops at \`/\`, \`**\` crosses it.
  exclude: ['/api/healthz', '/assets/**'],
});

initLogger(toLoggerConfig(config));

// Not through log: the sink would lose that event too, and warn without end.
function reportLostLogs(event: string, { message, cause }: Error): void {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'warn',
      service,
      event,
      message,
      cause: Error.isError(cause) ? cause.message : undefined,
    }),
  );
}

// A warning of Node or of a package, such as the logs that a sink dropped.
// NODE_NO_WARNINGS=1, in serve and in the image, stops Node's own line on
// stderr, which is not JSON.
process.on('warning', (warning) => {
  if (warning instanceof LogsDroppedWarning) {
    reportLostLogs('process.warning', warning);
    return;
  }
  log.warn({ event: 'process.warning', error: warning });
});

// The spans and then the logs each get this time: Docker kills a stop after 10 s.
export const lastExportMs = 3000;

export async function flushLogs(): Promise<void> {
  if (otlp === undefined) return;
  using limit = timeout(lastExportMs, { clock: globalThis });
  try {
    await untilAborted(otlp.flush(), limit.signal);
  } catch (cause) {
    reportLostLogs(
      'logs.flush.failed',
      new Error(
        'The last logs did not all reach the collector. Their number is unknown',
        { cause },
      ),
    );
  }
  // Node gives a warning to its listener on a later tick, and the caller exits.
  await setImmediate();
}

export { log } from 'evlog';
`;
}

/** src/instrumentation.ts as node-app wrote it from 0.8.857 to 0.8.860. */
export const instrumentationTsWithOptionalEndpoint = `import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import { startNodeSdk } from '@opentelemetry/sdk-node';
import { timeout, untilAborted } from '@zukhruf/async';

import { lastExportMs, log, resourceAttributes } from './logging.ts';

const sdk =
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT === undefined
    ? undefined
    : startNodeSdk({
        resourceAttributes,
        // Add each library to trace, such as new PgInstrumentation().
        instrumentations: [new RuntimeNodeInstrumentation()],
        // evlog sends the logs.
        logRecordProcessors: [],
      });

/** Sends the spans still batched. Lost spans never make a clean stop a crash. */
export async function shutdownTelemetry(): Promise<void> {
  if (sdk === undefined) return;
  using limit = timeout(lastExportMs, { clock: globalThis });
  try {
    await untilAborted(sdk.shutdown(), limit.signal);
  } catch (error) {
    log.warn({ event: 'telemetry.shutdown.failed', error });
  }
}
`;

/** src/testing/stack.ts as node-app wrote it from 0.8.847 to 0.8.860. */
export function testingStackTsWithoutEndpoint({
  name,
  projectName,
  rootOffset,
  port,
}: Pick<App, 'name' | 'projectName' | 'rootOffset' | 'port'>): string {
  const root = posix.join('../..', rootOffset).replace(/\/$/, '');
  return `import { hash } from 'node:crypto';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { ComposeStack } from '@zukhruf/compose-stack';
import { Docker } from '@zukhruf/docker';
import { DockerOwner } from '@zukhruf/docker-reaper';
import { TemporaryFiles } from '@zukhruf/fs';

export { ComposeStackStartError } from '@zukhruf/compose-stack';

const root = join(import.meta.dirname, '${root}');
const clock = globalThis;
const environment = process.env;

const docker = await Docker.connect({ environment, clock });
const images = { lease: 'busybox:1.37.0', reaper: 'docker:28.5.2-cli' };
await Promise.all(
  Object.values(images).map(async (image) => {
    if ((await docker.images.inspect(image)) === undefined)
      await docker.images.pull(image);
  }),
);
const stacks = new ComposeStack({
  owner: new DockerOwner({ docker, images, clock }),
  environment,
  clock,
  name: '${imageTagFor(projectName)}',
  files: [join(root, 'compose.yml')],
});
const temporary = new TemporaryFiles();

/** What env.ts gets in each test: no value of a .env file or of the shell. */
const settings = {
  DEPLOYMENT_ENVIRONMENT: 'test',
  ALLOWED_ORIGINS: 'http://localhost',
};

export async function startServer(
  { name, signal }: Pick<TestContext, 'name' | 'signal'>,
  {
    variables = {},
    profiles = [],
  }: {
    variables?: Readonly<Record<string, string>>;
    profiles?: readonly string[];
  } = {},
) {
  await using resources = new AsyncDisposableStack();
  const given = { ...settings, ...variables };
  // A bare name takes its value from the variables of the stack, as it is.
  const envFile = resources.use(
    await temporary.directory('${name}-env-', {
      files: { '.env': \`\${Object.keys(given).join('\\n')}\\n\` },
    }),
  );
  const stack = resources.use(
    await stacks.start(
      {
        start: ['${name}'],
        logDirectory: join(root, 'test-output/stacks/${name}', folder(name)),
        variables: {
          ...given,
          COMPOSE_PROFILES: ['${name}', ...profiles].join(','),
          BUILD_SHA: 'test',
          ${variablePrefix(name)}_ENV_FILE: join(envFile.path, '.env'),
        },
      },
      { signal },
    ),
  );
  const owned = resources.move();
  return {
    url: 'http://${name}:${port}',
    fetch: stack.fetch,
    stop: () => stack.stop('${name}', { signal }),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** A title can be longer than a file name may be. */
function folder(title: string): string {
  const words = title.replaceAll(/[^a-z0-9]+/gi, '-').slice(0, 80);
  return \`\${words}-\${hash('sha256', title).slice(0, 8)}\`;
}
`;
}
