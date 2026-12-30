import { type Tree, joinPathFragments, readJson } from '@nx/devkit';

import { composePath } from '../../generators/compose.ts';
import type { ProjectPackageJson } from '../../generators/node-app/project/package-json.ts';
import { zukhrufVersion } from '../../generators/versions.ts';
import {
  edit,
  part,
} from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import {
  migrateBackends,
  raiseDeclaredPins,
  sourceFiles,
  updateJsonIfChanged,
} from '../workspace.ts';
import {
  instrumentationTsWithProtocolChoice as before,
  drainOptions,
  protocolVariables,
} from './written-before-one-otlp-format.ts';

const evlog = '@zukhruf/evlog';
/** The first release of @zukhruf/evlog with sendLogRecordsToEvlog(). */
const recordsSince = '0.8.888';
const jsonExporter = '@opentelemetry/exporter-trace-otlp-http';
const variables =
  'OTEL_EXPORTER_OTLP_PROTOCOL and OTEL_EXPORTER_OTLP_LOGS_PROTOCOL';

// Frozen: a later change of the templates must not change what this migration writes.
const evlogImport = `import {
  removeErrorText,
  sendLogRecordsToEvlog,
} from '@zukhruf/evlog/opentelemetry';
`;
const recordProcessors = '  logRecordProcessors: [sendLogRecordsToEvlog()],\n';
const exporterImport =
  "import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';\n";
const spanExporter =
  '    new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),\n';
const jsonLogs = `    // evlog's protobuf encoder blocks the event loop about 40 times longer.
    protocol: 'http/json',
`;

const noRecords = part(before, '  // evlog sends', '[],\n');
// require-otlp-endpoint leaves these indentations where Prettier does not run.
const indentedNoRecords = noRecords.replaceAll(/^ +/gm, ' '.repeat(8));
const indentedDrainOptions = drainOptions.replaceAll(/^ +/gm, ' '.repeat(10));

interface Change {
  path: string;
  /** Whether the file has nothing left to change, by this migration or by hand. */
  isDone: (text: string) => boolean;
  /** The changed file, or undefined when it is not as node-app wrote it. */
  change: (text: string) => string | undefined;
  byHand: string;
}

const records: Change = {
  path: 'src/instrumentation.ts',
  isDone: (text) => !/\blogRecordProcessors:\s*\[\s*\]/.test(text),
  change: (text) =>
    edit(text.replace(indentedNoRecords, noRecords), [
      [part(before, 'import { removeErrorText', '\n'), evlogImport],
      [noRecords, recordProcessors],
    ]),
  byHand: `logRecordProcessors: [] loses each log record that an instrumentation emits. Import sendLogRecordsToEvlog from ${evlog}/opentelemetry, which ${evlog} has since ${recordsSince}, and write logRecordProcessors: [sendLogRecordsToEvlog()]`,
};

const spans: Change = {
  path: 'src/instrumentation.ts',
  isDone: (text) =>
    !text.includes(jsonExporter) &&
    !text.includes('OTEL_EXPORTER_OTLP_PROTOCOL'),
  change: (text) =>
    edit(text, [
      [
        part(before, 'import { OTLPTraceExporter as Json', "proto';\n"),
        exporterImport,
      ],
      [part(before, '    new BatchSpanProcessor', '    }),\n'), spanExporter],
    ]),
  byHand: `send the spans as protobuf only: give the BatchSpanProcessor exporter: new OTLPTraceExporter() of @opentelemetry/exporter-trace-otlp-proto, and remove ${jsonExporter} from the package.json when no file imports it`,
};

const logs: Change = {
  path: 'src/logging.ts',
  isDone: (text) =>
    !/\bcreateOTLPDrain\(/.test(text) ||
    /\bprotocol:\s*['"]http\/json['"]/.test(text),
  change: (text) =>
    edit(text.replace(indentedDrainOptions, drainOptions), [
      [
        drainOptions,
        drainOptions.replace('    resource', () => `${jsonLogs}    resource`),
      ],
    ]),
  byHand:
    "give createOTLPDrain protocol: 'http/json', because the protobuf encoder of evlog blocks the event loop about 40 times longer",
};

const env: Change = {
  path: 'src/env.ts',
  isDone: (text) => !/\bOTEL_EXPORTER_OTLP_(?:LOGS_)?PROTOCOL\b/.test(text),
  change: (text) =>
    text.includes(protocolVariables)
      ? text.replace(protocolVariables, '')
      : undefined,
  byHand: `remove ${variables}`,
};

/** #12026, #12029: evlog gets each log record of an instrumentation, the spans leave as protobuf and the logs as JSON. */
export default async function sendLogRecordsAndOneOtlpFormat(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(
    tree,
    'send-log-records-and-one-otlp-format',
    (root) => {
      const recordSteps = apply(tree, root, records);
      const spanSteps = apply(tree, root, spans);
      const formatSteps = [...spanSteps, ...apply(tree, root, logs)];
      return [
        ...recordSteps,
        ...formatSteps,
        // Until both files name their format, env.ts must refuse grpc, over which evlog sends no log.
        ...(formatSteps.length === 0
          ? apply(tree, root, env)
          : [
              `after that, remove ${variables} from ${joinPathFragments(root, env.path)}`,
            ]),
        ...completeManifest(tree, root),
        ...settingsWithNoEffect(tree, root),
      ];
    },
  );
}

function apply(
  tree: Tree,
  root: string,
  { path, isDone, change, byHand }: Change,
): string[] {
  const file = joinPathFragments(root, path);
  const text = tree.read(file, 'utf-8');
  if (text === null || isDone(text)) return [];
  const changed = change(text);
  if (changed === undefined)
    return [
      `${file} is not as node-app wrote it, so it stays. By hand: ${byHand}`,
    ];
  tree.write(file, changed);
  return [];
}

/** Raises @zukhruf/evlog where the backend uses sendLogRecordsToEvlog(), and removes the JSON exporter that no file imports. */
function completeManifest(tree: Tree, root: string): string[] {
  const path = joinPathFragments(root, 'package.json');
  const holds = (file: string, text: string) =>
    tree.read(file, 'utf-8')?.includes(text) === true;
  const changes: string[] = [];
  if (
    holds(joinPathFragments(root, records.path), 'sendLogRecordsToEvlog') &&
    raiseDeclaredPins(tree, path, { [evlog]: zukhrufVersion }).length > 0
  )
    changes.push(`gets ${evlog} ${zukhrufVersion}`);
  const manifest = readJson<ProjectPackageJson>(tree, path);
  if (
    manifest.dependencies?.[jsonExporter] !== undefined &&
    !sourceFiles(tree, root).some((file) => holds(file, jsonExporter))
  ) {
    updateJsonIfChanged(tree, path, manifest, ({ dependencies }) => {
      delete dependencies?.[jsonExporter];
    });
    changes.push(`loses ${jsonExporter}, which no file imports`);
  }
  if (changes.length === 0) return [];
  return [
    `${path} ${changes.join(' and ')}. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`,
  ];
}

function settingsWithNoEffect(tree: Tree, root: string): string[] {
  const found = [
    `${root}/.env`,
    `${root}/.env.example`,
    `${root}/Dockerfile`,
    composePath,
    '.env',
    '.env.example',
  ].flatMap((path) => {
    const settings = (tree.read(path, 'utf-8') ?? '').replaceAll(
      /(?:^|\s)#.*$/gm,
      '',
    );
    const names = new Set(
      settings.match(/\bOTEL_EXPORTER_OTLP_(?:LOGS_)?PROTOCOL\b/g),
    );
    return names.size === 0 ? [] : [`${[...names].join(' and ')} in ${path}`];
  });
  if (found.length === 0) return [];
  return [
    `the spans of ${root} leave as protobuf and its logs as JSON, with no variable for either. Remove each setting that was made for it: ${found.join(', ')}. One of OTEL_EXPORTER_OTLP_PROTOCOL that stays picks the format of the metrics alone, and no check refuses grpc there`,
  ];
}
