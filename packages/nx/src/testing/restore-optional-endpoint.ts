import { type Tree, joinPathFragments } from '@nx/devkit';

import { appDirectory } from '../generators/app-directory.ts';
import {
  collectorEntryWithUnset,
  instrumentationTsWithOptionalEndpoint,
  loggingTsWithOptionalEndpoint,
  optionalEndpoint,
  readsThree,
} from '../migrations/require-otlp-endpoint/written-before-required-endpoint.ts';
import { nodeAppRoots } from '../migrations/workspace.ts';
import { generatedFile } from './generator-tree.ts';
import { replaceText } from './replace-in.ts';
import { restoreAddressConstants } from './restore-address-constants.ts';

const requiredEndpoint = `  // The OTLP collector of the logs, the spans and the metrics.
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }),
`;
const collectorEntry = `# The OTLP collector that gets the logs, the spans and the metrics, required.
# This one is a service of compose.yml: a process of the host does not reach it.
OTEL_EXPORTER_OTLP_ENDPOINT=http://telemetry-collector:4318
`;

/** What stack.ts has since the endpoint is required, and what stood in its place. */
const harnessLines = [
  [
    `  // Port 2 refuses at once, while fetch blocks port 9 itself and a service that is off takes about 5 s.
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2',
`,
    '',
  ],
  [
    `    variables?: Readonly<Record<string, string>> & {
      /** The profile telemetry sets it. */
      OTEL_EXPORTER_OTLP_ENDPOINT?: never;
    };
`,
    '    variables?: Readonly<Record<string, string>>;\n',
  ],
  [
    `  const given = {
    ...settings,
    ...(profiles.includes('telemetry') && {
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://telemetry-collector:4318',
    }),
    ...variables,
  };
`,
    '  const given = { ...settings, ...variables };\n',
  ],
  ["        start: [\n          '", "        start: ['"],
  [
    `',
          // The app waits for its start only, not until it answers.
          ...(profiles.includes('telemetry') ? ['telemetry-mcp'] : []),
        ],
`,
    "'],\n",
  ],
] as const;

/**
 * Brings each backend that today's node-app wrote back to the one of 0.8.860,
 * which sent nothing when OTEL_EXPORTER_OTLP_ENDPOINT was unset. A backend
 * whose endpoint is optional already stays.
 */
export function restoreOptionalEndpoint(tree: Tree): void {
  restoreAddressConstants(tree);
  for (const root of nodeAppRoots(tree)) {
    const file = (path: string) => joinPathFragments(root, path);
    if (!generatedFile(tree, file('src/env.ts')).includes(requiredEndpoint))
      continue;
    replaceText(tree, file('src/env.ts'), requiredEndpoint, optionalEndpoint);
    replaceText(
      tree,
      file('src/env.ts'),
      '  // logging.ts reads these two, and BUILD_SHA, before this check runs. The\n',
      readsThree,
    );
    tree.write(
      file('src/logging.ts'),
      loggingTsWithOptionalEndpoint(appDirectory(root).name),
    );
    tree.write(
      file('src/instrumentation.ts'),
      instrumentationTsWithOptionalEndpoint,
    );
    for (const path of ['.env.example', '.env'])
      replaceText(tree, file(path), collectorEntry, collectorEntryWithUnset);
    // restoreProcessHarness deletes it.
    if (!tree.exists(file('src/testing/stack.ts'))) continue;
    for (const [today, before] of harnessLines)
      replaceText(tree, file('src/testing/stack.ts'), today, before);
  }
}
