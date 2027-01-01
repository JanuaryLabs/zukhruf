import { type Tree, joinPathFragments, readJson } from '@nx/devkit';

import { addMissingKeys } from '../../generators/add-keys.ts';
import type { ProjectPackageJson } from '../../generators/node-app/project/package-json.ts';
import {
  appPackageVersions as versions,
  zukhrufVersion,
} from '../../generators/versions.ts';
import {
  type Edits,
  edit,
  part,
} from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import {
  migrateBackends,
  raiseDeclaredPins,
  updateJsonIfChanged,
} from '../workspace.ts';
import { loggingTsWithRemoteSink } from './written-before-opentelemetry-logs.ts';

const evlog = '@zukhruf/evlog';

// The packages that the frozen imports below name.
const imported = {
  '@opentelemetry/exporter-logs-otlp-http':
    versions['@opentelemetry/exporter-logs-otlp-http'],
  '@opentelemetry/resources': versions['@opentelemetry/resources'],
  '@opentelemetry/sdk-logs': versions['@opentelemetry/sdk-logs'],
};

// No edit reads what the name of an app changes.
const before = loggingTsWithRemoteSink('backend');

const timersImport = "import { setImmediate } from 'node:timers/promises';\n";
const drainImport = "import { createOTLPDrain } from 'evlog/otlp';\n";
const conventionsImport = 'import {\n  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,\n';
const sink = part(before, 'const otlp', '\n);\n');

// require-otlp-endpoint leaves other indentations where Prettier does not run.
const indentedSink = new RegExp(
  sink
    .split('\n')
    .map((line) => RegExp.escape(line.trimStart()))
    .join('\n *'),
);

// Frozen: a later change of the template must not change what this migration writes.
const edits: Edits = [
  [
    conventionsImport,
    `import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
} from '@opentelemetry/sdk-logs';
${conventionsImport}`,
  ],
  [
    "import { LogsDroppedWarning, RemoteSink, serverPreset } from '@zukhruf/evlog';\n",
    "import { serverPreset } from '@zukhruf/evlog';\n",
  ],
  [
    "import { traceContext } from '@zukhruf/evlog/opentelemetry';\n",
    `import {
  sendEventsToOpenTelemetry,
  traceContext,
} from '@zukhruf/evlog/opentelemetry';
`,
  ],
  [
    sink,
    `// Never the provider of startNodeSdk(): sendLogRecordsToEvlog() makes an event
// of each record there, so each event would go around without end.
const logs = new LoggerProvider({
  resource: resourceFromAttributes(resourceAttributes),
  processors: [
    new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }),
  ],
});
`,
  ],
  [
    '  plugins: [traceContext(), otlp.plugin()],\n',
    `  plugins: [traceContext(), sendEventsToOpenTelemetry(logs.getLogger('evlog'))],
`,
  ],
  [
    part(before, '// Not through log', '\n});\n'),
    `// A warning of Node or of a package. NODE_NO_WARNINGS=1, in serve and in the
// image, stops Node's own line on stderr, which is not JSON.
process.on('warning', (warning) => {
  log.warn({ event: 'process.warning', error: warning });
});
`,
  ],
  [
    part(before, '    await untilAborted(otlp', '\n}\n'),
    `    await untilAborted(logs.forceFlush(), limit.signal);
  } catch (error) {
    log.warn({ event: 'logs.flush.failed', error });
  }
}
`,
  ],
];

/** #12174: the OpenTelemetry SDK sends the events of a backend, in place of a RemoteSink over the createOTLPDrain of evlog. */
export default async function sendLogsThroughOpenTelemetry(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, 'send-logs-through-opentelemetry', (root) => {
    const path = joinPathFragments(root, 'src/logging.ts');
    const logging = tree.read(path, 'utf-8');
    if (logging === null || !/\bcreateOTLPDrain\(/.test(logging)) return [];
    const moved = move(logging);
    if (moved === undefined) {
      const packages = Object.entries(imported)
        .map(([dependency, version]) => `${dependency} ${version}`)
        .join(', ');
      return [
        `${path} is not as node-app wrote it, so it stays. By hand: add ${packages} to the dependencies of ${root}, raise ${evlog} to ${zukhrufVersion}, and in place of the RemoteSink over createOTLPDrain give the plugins sendEventsToOpenTelemetry() of ${evlog}/opentelemetry with a logger of a LoggerProvider of its own, never the one of startNodeSdk(). The README of ${evlog} shows it`,
      ];
    }
    tree.write(path, moved);
    return declareImported(tree, joinPathFragments(root, 'package.json'));
  });
}

/** The logging.ts that sends through the SDK, or undefined when `text` is not as node-app wrote it. */
function move(text: string): string | undefined {
  // edit() takes an empty text as made already, so it cannot delete these two.
  if (!text.includes(timersImport) || !text.includes(drainImport))
    return undefined;
  return edit(
    text.replace(indentedSink, () => sink),
    edits,
  )
    ?.replace(timersImport, '')
    .replace(drainImport, '')
    .trimStart();
}

function declareImported(tree: Tree, path: string): string[] {
  const manifest = readJson<ProjectPackageJson>(tree, path);
  const missing = Object.entries(imported).filter(
    ([dependency]) => manifest.dependencies?.[dependency] === undefined,
  );
  updateJsonIfChanged(tree, path, manifest, (own) => {
    own.dependencies = addMissingKeys(own.dependencies, imported);
  });
  const pins = { ...imported, [evlog]: zukhrufVersion };
  const moves = raiseDeclaredPins(tree, path, pins);
  const raised = Object.entries(pins).filter(([dependency]) =>
    moves.some((move) => move.startsWith(`${path} ${dependency} `)),
  );
  const gets = [...missing, ...raised].map(
    ([dependency, version]) => `${dependency} ${version}`,
  );
  if (gets.length === 0) return [];
  return [
    `${path} gets ${gets.join(', ')}, which src/logging.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`,
  ];
}
