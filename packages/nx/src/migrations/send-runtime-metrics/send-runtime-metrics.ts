import { type Tree, joinPathFragments, readJson } from '@nx/devkit';

import { addMissingKeys } from '../../generators/add-keys.ts';
import {
  ComposeFileError,
  asRecord,
  composePath,
  moveComposeService,
  readComposeServices,
} from '../../generators/compose.ts';
import type { ProjectPackageJson } from '../../generators/node-app/project/package-json.ts';
import { appPackageVersions as versions } from '../../generators/versions.ts';
import { instrumentationTsWithOptionalEndpoint } from '../require-otlp-endpoint/written-before-required-endpoint.ts';
import {
  edit,
  part,
} from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import { migrateBackends, updateJsonIfChanged } from '../workspace.ts';
import { optionsWithoutMetrics } from './written-before-metrics.ts';

const name = 'send-runtime-metrics';
const runtime = '@opentelemetry/instrumentation-runtime-node';
const collector = 'telemetry-collector';
const spansTtl = 'HYPERDX_OTEL_EXPORTER_TRACES_TTL';
const metricsTtl = 'HYPERDX_OTEL_EXPORTER_METRICS_TTL';

const sdkImport = "import { startNodeSdk } from '@opentelemetry/sdk-node';\n";

/**
 * #11674, ADR 0042 decision 4: a backend sends the default metrics of the
 * OpenTelemetry SDK and those of the Node runtime, and the local telemetry
 * keeps them as long as the spans.
 */
export default async function sendRuntimeMetrics(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const collectorSteps = keepMetrics(tree).map((step) => `${name}: ${step}`);
  const { nextSteps } = await migrateBackends(tree, name, (root) =>
    moveInstrumentation(tree, root),
  );
  return { nextSteps: [...collectorSteps, ...nextSteps] };
}

function moveInstrumentation(tree: Tree, root: string): string[] {
  const path = joinPathFragments(root, 'src/instrumentation.ts');
  const instrumentation = tree.read(path, 'utf-8');
  if (
    instrumentation === null ||
    (instrumentation.includes('new RuntimeNodeInstrumentation(') &&
      !instrumentation.includes('metricReaders: []'))
  )
    return [];
  const moved = edit(instrumentation, [
    [
      sdkImport,
      part(instrumentationTsWithOptionalEndpoint, 'import ', sdkImport),
    ],
    [
      optionsWithoutMetrics,
      part(
        instrumentationTsWithOptionalEndpoint,
        '        // Add each',
        'evlog sends the logs.\n',
      ),
    ],
  ]);
  if (moved === undefined)
    return [
      `${path} lost the lines node-app wrote, so it stays. To send the metrics of Node (event loop delay, heap, garbage collection), add ${runtime} ${versions[runtime]} to the dependencies of ${root}, give startNodeSdk new RuntimeNodeInstrumentation() in instrumentations, and remove metricReaders: [], which sends no metric`,
    ];
  tree.write(path, moved);
  return declareRuntime(tree, joinPathFragments(root, 'package.json'));
}

function declareRuntime(tree: Tree, path: string): string[] {
  const manifest = readJson<ProjectPackageJson>(tree, path);
  if (manifest.dependencies?.[runtime] !== undefined) return [];
  updateJsonIfChanged(tree, path, manifest, (own) => {
    own.dependencies = addMissingKeys(own.dependencies, {
      [runtime]: versions[runtime],
    });
  });
  return [
    `${path} gets ${runtime}, which src/instrumentation.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`,
  ];
}

/** Gives the metrics the retention that the collector has for the spans. */
function keepMetrics(tree: Tree): string[] {
  const service = readCollector(tree);
  if (service === undefined) return [];
  const { profiles: _, ...definition } = service;
  const environment = asRecord(definition['environment']);
  if (environment === undefined)
    return namesMetricsTtl(definition['environment'])
      ? []
      : [
          `${collector} in ${composePath} has an environment that is no map, so it stays, and ClickHouse keeps the metrics for 30 days. By hand: give its environment ${metricsTtl} with the value of ${spansTtl}`,
        ];
  const ttl = environment[spansTtl];
  if (ttl === undefined || environment[metricsTtl] !== undefined) return [];
  const variables = Object.entries(environment);
  const position = variables.findIndex(([key]) => key === spansTtl) + 1;
  const next = Object.fromEntries(
    variables.toSpliced(position, 0, [metricsTtl, ttl]),
  );
  const keys = { name: collector, profile: 'telemetry' };
  if (
    moveComposeService(
      tree,
      { ...keys, definition: { ...definition, environment: next } },
      { ...keys, definition },
    )
  )
    return [];
  return [
    `${collector} in ${composePath} has an anchor or another profile, so it stays, and ClickHouse keeps the metrics for 30 days. By hand: give its environment ${JSON.stringify({ [metricsTtl]: ttl })}`,
  ];
}

/** Whether an environment written as a list, `- KEY=value`, has the retention of the metrics. */
const namesMetricsTtl = (environment: unknown): boolean =>
  Array.isArray(environment) &&
  environment.some((variable) => String(variable).startsWith(`${metricsTtl}=`));

/** The collector of the local telemetry, or undefined when compose.yml has none or is no YAML. */
function readCollector(tree: Tree): Record<string, unknown> | undefined {
  try {
    return asRecord(readComposeServices(tree)[collector]);
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return undefined;
  }
}
