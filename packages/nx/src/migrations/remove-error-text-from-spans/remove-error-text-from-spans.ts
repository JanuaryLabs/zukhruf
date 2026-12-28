import { type Tree, joinPathFragments, readJson } from '@nx/devkit';
import { coerce, lt } from 'semver';

import { addMissingKeys } from '../../generators/add-keys.ts';
import { composePath } from '../../generators/compose.ts';
import { entryStart } from '../../generators/env-file.ts';
import type { ProjectPackageJson } from '../../generators/node-app/project/package-json.ts';
import {
  appPackageVersions as versions,
  zukhrufVersion,
} from '../../generators/versions.ts';
import {
  edit,
  part,
} from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import {
  migrateBackends,
  raiseDeclaredPins,
  updateJsonIfChanged,
} from '../workspace.ts';
import { instrumentationTsWithSdkProcessors as before } from './written-before-error-text-removal.ts';

const name = 'remove-error-text-from-spans';
const evlog = '@zukhruf/evlog';
/** The first release of @zukhruf/evlog with removeErrorText(). */
const removerSince = '0.8.869';
const sdkTrace = '@opentelemetry/sdk-trace';

// The packages that the frozen imports below name.
const imported = {
  '@opentelemetry/exporter-trace-otlp-http':
    versions['@opentelemetry/exporter-trace-otlp-http'],
  '@opentelemetry/exporter-trace-otlp-proto':
    versions['@opentelemetry/exporter-trace-otlp-proto'],
  [sdkTrace]: versions[sdkTrace],
};

/** The source of a RegExp for each variable that the SDK reads only when it gets no list of span processors. */
const unread =
  '(OTEL_TRACES_EXPORTER|OTEL_EXPORTER_OTLP_TRACES_PROTOCOL|OTEL_BSP_\\w+)';

// Frozen: a later change of the templates must not change what this migration writes.
const exporterImports = `import { OTLPTraceExporter as JsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as ProtobufTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
`;
const processorImport =
  "import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';\n";
const removerImport =
  "import { removeErrorText } from '@zukhruf/evlog/opentelemetry';\n";
const spanProcessors = `  // A list here replaces the SDK's own processors, so it must name the exporter too.
  spanProcessors: [
    removeErrorText(),
    new BatchSpanProcessor({
      exporter:
        process.env.OTEL_EXPORTER_OTLP_PROTOCOL === 'http/json'
          ? new JsonTraceExporter()
          : new ProtobufTraceExporter(),
    }),
  ],
`;

const runtimeImport = part(before, 'import { RuntimeNode', '\n');
const sdkImport = part(before, 'import { startNodeSdk', '\n');
const asyncImport = part(before, 'import { timeout', '\n');
const sdkStart = part(before, 'const sdk', '  resourceAttributes,\n');
// require-otlp-endpoint leaves this indentation where Prettier does not run.
const indentedStart = sdkStart.replace('  resource', '        resource');

const canHoldText =
  'so it stays, and a span can hold the text of an error, which can quote a value of the data';

/** #11901: no span that leaves a backend holds the text of an error. */
export default async function removeErrorTextFromSpans(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, name, (root) => {
    const path = joinPathFragments(root, 'src/instrumentation.ts');
    const instrumentation = tree.read(path, 'utf-8');
    if (instrumentation === null)
      return [
        `${root} sends no spans, because src/instrumentation.ts is missing. By hand: start the OpenTelemetry SDK in src/instrumentation.ts, with removeErrorText() of ${evlog}/opentelemetry, which ${evlog} has since ${removerSince}, first in its spanProcessors`,
      ];
    if (instrumentation.includes('spanProcessors'))
      return instrumentation.includes('removeErrorText')
        ? []
        : [
            `${path} has its own spanProcessors with no removeErrorText(), ${canHoldText}. By hand: ${useRemover(tree, root)} Add these two lines, the second one first in the list:\n${removerImport}removeErrorText(),`,
          ];
    const moved = edit(instrumentation.replace(indentedStart, sdkStart), [
      [runtimeImport, `${exporterImports}${runtimeImport}`],
      [sdkImport, `${sdkImport}${processorImport}`],
      [asyncImport, `${asyncImport}${removerImport}`],
      [sdkStart, `${sdkStart}${spanProcessors}`],
    ]);
    if (moved === undefined) {
      const packages = Object.entries(imported)
        .map(([dependency, version]) => `${dependency} ${version}`)
        .join(', ');
      return [
        `${path} is not as node-app wrote it, ${canHoldText}. By hand: ${useRemover(tree, root)} Add ${packages} to the dependencies of ${root}, these imports to the file:\n${exporterImports}${processorImport}${removerImport}and this option to startNodeSdk (with this list the SDK no longer reads OTEL_TRACES_EXPORTER, OTEL_EXPORTER_OTLP_TRACES_PROTOCOL or OTEL_BSP_*):\n${spanProcessors.trimEnd()}`,
      ];
    }
    tree.write(path, moved);
    return [
      ...declareImported(tree, joinPathFragments(root, 'package.json')),
      ...settingsWithNoEffect(tree, root),
    ];
  });
}

/** Where a person finds removeErrorText(), and whether the declared @zukhruf/evlog is too old for it. */
function useRemover(tree: Tree, root: string): string {
  const path = joinPathFragments(root, 'package.json');
  const { dependencies, devDependencies } = readJson<ProjectPackageJson>(
    tree,
    path,
  );
  const version = dependencies?.[evlog] ?? devDependencies?.[evlog];
  const declared = coerce(version, { includePrerelease: true });
  const raise =
    declared !== null && lt(declared, removerSince)
      ? ` ${path} declares ${version ?? ''}, so raise it.`
      : '';
  return `use removeErrorText() of ${evlog}/opentelemetry, which ${evlog} has since ${removerSince}.${raise}`;
}

function settingsWithNoEffect(tree: Tree, root: string): string[] {
  const entry = new RegExp(entryStart(unread), 'gm');
  const mention = new RegExp(String.raw`\b${unread}\b`, 'g');
  const comment = /(?:^|\s)#.*$/gm;
  const found = (
    [
      [`${root}/.env`, entry],
      [`${root}/.env.example`, entry],
      [`${root}/Dockerfile`, mention],
      [composePath, mention],
      ['.env', entry],
      ['.env.example', entry],
    ] as const
  ).flatMap(([path, setting]) => {
    const content = (tree.read(path, 'utf-8') ?? '').replaceAll(comment, '');
    const names = new Set(
      [...content.matchAll(setting)].map(([, variable]) => variable),
    );
    return names.size === 0 ? [] : [`${[...names].join(' and ')} in ${path}`];
  });
  if (found.length === 0) return [];
  return [
    `the spans of ${root} now always leave by OTLP in the format of OTEL_EXPORTER_OTLP_PROTOCOL, so these settings no longer have an effect on it. Remove each one that was set for it: ${found.join(', ')}`,
  ];
}

function declareImported(tree: Tree, path: string): string[] {
  const manifest = readJson<ProjectPackageJson>(tree, path);
  const missing = Object.keys(imported).filter(
    (dependency) => manifest.dependencies?.[dependency] === undefined,
  );
  updateJsonIfChanged(tree, path, manifest, (own) => {
    own.dependencies = addMissingKeys(own.dependencies, imported);
  });
  const pins = { [evlog]: zukhrufVersion, [sdkTrace]: versions[sdkTrace] };
  const moves = raiseDeclaredPins(tree, path, pins);
  const raised = Object.entries(pins)
    .filter(([dependency]) =>
      moves.some((move) => move.startsWith(`${path} ${dependency} `)),
    )
    .map(([dependency, version]) => `${dependency} ${version}`);
  const gets = [...missing, ...raised];
  if (gets.length === 0) return [];
  return [
    `${path} gets ${gets.join(', ')}, which src/instrumentation.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`,
  ];
}
