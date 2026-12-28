import { type Tree, joinPathFragments, readJson } from '@nx/devkit';

import { addMissingKeys } from '../../generators/add-keys.ts';
import { appDirectory } from '../../generators/app-directory.ts';
import {
  type ProjectPackageJson,
  jsonOnlyEnv,
} from '../../generators/node-app/project/package-json.ts';
import { jsonOnlyLines } from '../../generators/node-app/server-build/build-stages.ts';
import { envExample } from '../../generators/node-app/source/env-example.ts';
import { envTs } from '../../generators/node-app/source/env.ts';
import { instrumentationTs } from '../../generators/node-app/source/instrumentation.ts';
import { loggingTs } from '../../generators/node-app/source/logging.ts';
import { serverTs } from '../../generators/node-app/source/server.ts';
import {
  appPackageVersions as versions,
  zukhrufVersion,
} from '../../generators/versions.ts';
import { importsWithoutMetrics } from '../send-runtime-metrics/written-before-metrics.ts';
import { wholeEnvLine } from '../update-0-8-639/move-backends-to-zukhruf-evlog.ts';
import {
  type Edits,
  edit,
  part,
} from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import { collectorEntryBefore } from '../update-0-8-844/written-before-telemetry.ts';
import { migrateBackends, updateJsonIfChanged } from '../workspace.ts';
import {
  endpointOfSpans,
  instrumentationTsWithResource,
  logDirEntry,
  logVariablesWithFile,
  loggingTsWithFile,
  stopWithLogsFirst,
  tracingEntry,
} from './written-before-otlp-logs.ts';

const name = 'send-backend-logs-over-otlp';
const imported = {
  '@opentelemetry/semantic-conventions':
    versions['@opentelemetry/semantic-conventions'],
  '@zukhruf/async': zukhrufVersion,
};
const listener = "process.on('warning'";
const logFile = /\b(?:LOG_DIR|FileSink)\b/;

/**
 * #11629, ADR 0043 decision 9: a backend sends its logs by OTLP and writes no
 * log file, and its stop gives the spans and the logs a limit each (#11497). A
 * logging.ts that a person changed can still read LOG_DIR, so it
 * keeps the whole backend as it is.
 */
export default async function sendBackendLogsOverOtlp(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, name, (root) => moveBackend(tree, root));
}

function moveBackend(tree: Tree, root: string): string[] {
  const path = joinPathFragments(root, 'src/logging.ts');
  const logging = tree.read(path, 'utf-8') ?? '';
  if (!logFile.test(logging)) return removeLogDir(tree, root);
  const moved = moveLogging(logging);
  if (moved === undefined)
    return [
      `${path} lost the lines node-app wrote, so ${root} stays as it is. By hand: send the logs with new RemoteSink('otlp', createOTLPDrain(…)) when OTEL_EXPORTER_OTLP_ENDPOINT is set, as a new node-app does, and remove the FileSink and LOG_DIR`,
    ];
  tree.write(path, moved);
  return [
    ...declareImported(tree, joinPathFragments(root, 'package.json')),
    ...(logging.includes(listener) ? [] : silenceNode(tree, root)),
    ...stopWithSpansFirst(tree, joinPathFragments(root, 'src/server.ts')),
    ...moveInstrumentation(
      tree,
      joinPathFragments(root, 'src/instrumentation.ts'),
    ),
    ...removeLogDir(tree, root),
  ];
}

function moveLogging(logging: string): string | undefined {
  // A sink or a resource of the person's own would bind a name twice.
  if (
    /\b(?:otlp|resourceAttributes|const environment|lastExportMs|reportLostLogs)\b/.test(
      logging,
    )
  )
    return undefined;
  const service = /^export const service = '([^']*)';$/m.exec(logging)?.[1];
  if (service === undefined) return undefined;
  const before = loggingTsWithFile(service);
  const today = loggingTs(service);
  const serviceLine = `export const service = '${service}';\n`;
  const evlogLine = "toLoggerConfig } from 'evlog';\n";
  const otlpImport = "import { createOTLPDrain } from 'evlog/otlp';\n";
  const listenerNow = part(today, '// Not through log', '\n});\n');
  const flush = ['export async function flushLogs', '\n}\n'] as const;
  const start = 'initLogger(toLoggerConfig(config));\n';
  const edits: Edits = [
    [
      part(before, 'import ', "'@zukhruf/evlog';\n"),
      part(today, 'import ', "'@zukhruf/evlog';\n"),
    ],
    [
      part(before, '// This module', serviceLine),
      part(today, '// This module', '      );\n'),
    ],
    [
      '    environment: process.env.DEPLOYMENT_ENVIRONMENT,\n',
      '    environment,\n',
    ],
    [part(before, '  plugins: ', '\n'), part(today, '  plugins: ', '\n')],
    // The logging.ts of 0.8.639 to 0.8.730 has no listener for the warnings.
    ...(logging.includes(listener)
      ? [
          [evlogLine, `${evlogLine}${otlpImport}`] as const,
          [part(before, '// A warning of', '\n});\n'), listenerNow] as const,
        ]
      : [
          [
            `import { defineEvlog, initLogger, ${evlogLine}`,
            `import { defineEvlog, initLogger, log, ${evlogLine}${otlpImport}`,
          ] as const,
          [start, `${start}\n${listenerNow}`] as const,
        ]),
    [part(before, ...flush), part(today, '// The spans and', '\n}\n')],
  ];
  const moved = edit(logging, edits);
  // What a person added to the file can still use the sink that goes.
  return moved === undefined ||
    /\b(?:file|logDir)\b/.test(moved) ||
    logFile.test(moved)
    ? undefined
    : moved;
}

/** Declares each package that src/logging.ts now imports and the backend lacks. */
function declareImported(tree: Tree, path: string): string[] {
  const manifest = readJson<ProjectPackageJson>(tree, path);
  const missing = Object.keys(imported).filter(
    (dependency) => manifest.dependencies?.[dependency] === undefined,
  );
  if (missing.length === 0) return [];
  updateJsonIfChanged(tree, path, manifest, (own) => {
    own.dependencies = addMissingKeys(own.dependencies, imported);
  });
  return [
    `${path} gets ${missing.join(' and ')}, which src/logging.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`,
  ];
}

/** Stops the line that Node prints for each warning, which the new listener of logging.ts logs as JSON. */
function silenceNode(tree: Tree, root: string): string[] {
  const manifestPath = joinPathFragments(root, 'package.json');
  const manifest = readJson<ProjectPackageJson>(tree, manifestPath);
  updateJsonIfChanged(tree, manifestPath, manifest, (own) => {
    const serve = own.nx?.targets?.serve;
    own.nx = {
      ...own.nx,
      targets: {
        ...own.nx?.targets,
        serve: {
          ...serve,
          options: {
            ...serve?.options,
            env: addMissingKeys(serve?.options?.env, jsonOnlyEnv),
          },
        },
      },
    };
  });
  const path = joinPathFragments(root, 'Dockerfile');
  const dockerfile = tree.read(path, 'utf-8');
  if (dockerfile === null || dockerfile.includes(jsonOnlyLines)) return [];
  const sdkLevel = `ENV OTEL_LOG_LEVEL=${jsonOnlyEnv.OTEL_LOG_LEVEL}\n`;
  if (
    dockerfile.includes('NODE_NO_WARNINGS') ||
    dockerfile.split(sdkLevel).length !== 2 ||
    dockerfile.match(wholeEnvLine)?.length !== 1
  )
    return [
      `${path} lost the lines node-app wrote, so it stays. Set NODE_NO_WARNINGS=1 in its last stage: src/logging.ts logs each warning, and without the variable Node prints it a second time, not as JSON`,
    ];
  tree.write(
    path,
    dockerfile
      .replace(sdkLevel, '')
      .replace(wholeEnvLine, (envLine) => envLine + jsonOnlyLines),
  );
  return [];
}

function stopWithSpansFirst(tree: Tree, path: string): string[] {
  const server = tree.read(path, 'utf-8');
  if (!server?.includes('shutdownTelemetry')) return [];
  const moved = edit(server, [
    [
      stopWithLogsFirst,
      part(serverTs, '    // Before the logs', '    await flushLogs();\n'),
    ],
  ]);
  if (moved === undefined)
    return [
      `${path} lost the lines node-app wrote, so it stays. In onSignal, call shutdownTelemetry() before flushLogs(), so that the event of a failed export still reaches the collector`,
    ];
  tree.write(path, moved);
  return [];
}

function moveInstrumentation(tree: Tree, path: string): string[] {
  const instrumentation = tree.read(path, 'utf-8');
  if (instrumentation === null) return [];
  const resource = '        resourceAttributes,\n';
  const shutdown = ['export async function shutdown', '\n}\n'] as const;
  const moved = edit(instrumentation, [
    [
      part(instrumentationTsWithResource, 'import ', "'./logging.ts';\n"),
      importsWithoutMetrics,
    ],
    [
      part(
        instrumentationTsWithResource,
        '        resourceAttributes: {\n',
        '\n        },\n',
      ),
      resource,
    ],
    [
      part(instrumentationTsWithResource, ...shutdown),
      part(instrumentationTs, ...shutdown),
    ],
  ]);
  if (moved === undefined)
    return [
      `${path} lost the lines node-app wrote, so it stays. Give the spans the resourceAttributes of src/logging.ts, so that they name the same service, version and environment as the logs, and limit sdk.shutdown() to lastExportMs of that file, so that the stop ends before Docker kills it`,
    ];
  tree.write(path, moved);
  return [];
}

interface Replacement {
  before: string;
  today: string;
}

/** The lines that go with the log file, and those that named the endpoint of the spans alone. */
interface Lines {
  logDir: Replacement;
  endpoint: Replacement;
}

const envLines: Lines = {
  logDir: {
    before: logVariablesWithFile,
    today: part(envTs(3000), '  // logging.ts reads', "'production']),\n"),
  },
  endpoint: {
    before: endpointOfSpans,
    today: part(envTs(3000), '  // The OTLP collector', '\n    .optional(),\n'),
  },
};

function removeLogDir(tree: Tree, root: string): string[] {
  const exampleLines: Lines = {
    logDir: { before: logDirEntry(appDirectory(root).name), today: '' },
    endpoint: {
      before: tracingEntry,
      today: `${collectorEntryBefore}${part(envExample(3000), '# The headers', '_HEADERS=\n')}`,
    },
  };
  return [
    ...replaceLines(tree, joinPathFragments(root, 'src/env.ts'), envLines),
    ...['.env.example', '.env'].flatMap((file) =>
      replaceLines(tree, joinPathFragments(root, file), exampleLines),
    ),
  ];
}

function replaceLines(
  tree: Tree,
  path: string,
  { logDir, endpoint }: Lines,
): string[] {
  const content = tree.read(path, 'utf-8');
  if (!content?.includes('LOG_DIR')) return [];
  if (!content.includes(logDir.before))
    return [
      `${path} lost the lines node-app wrote for LOG_DIR, so it stays. Remove LOG_DIR: src/logging.ts writes no log file`,
    ];
  tree.write(
    path,
    content
      .replace(logDir.before, () => logDir.today)
      .replace(endpoint.before, () => endpoint.today),
  );
  return [];
}
