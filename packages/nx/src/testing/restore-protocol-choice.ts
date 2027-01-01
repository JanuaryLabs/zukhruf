import { type Tree, joinPathFragments, updateJson } from '@nx/devkit';

import {
  drainOptions,
  instrumentationTsWithProtocolChoice,
  protocolVariables,
} from '../migrations/send-log-records-and-one-otlp-format/written-before-one-otlp-format.ts';
import { nodeAppRoots } from '../migrations/workspace.ts';
import { generatedFile } from './generator-tree.ts';
import { replaceText } from './replace-in.ts';
import { restoreRemoteSink } from './restore-remote-sink.ts';

const endpoint =
  '  OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }),\n';
const todaysDrainOptions = `    semanticConventions: true,
    // evlog's protobuf encoder blocks the event loop about 40 times longer.
    protocol: 'http/json',
    resourceAttributes,
`;

/**
 * Brings each backend that today's node-app wrote back to the one before
 * #12026 and #12029, which lost the log records of an instrumentation and let
 * a variable pick the format of the spans and the logs. A backend that is
 * older already stays.
 */
export function restoreProtocolChoice(tree: Tree): void {
  restoreRemoteSink(tree);
  for (const root of nodeAppRoots(tree)) {
    const file = (path: string) => joinPathFragments(root, path);
    const instrumentation = file('src/instrumentation.ts');
    if (!generatedFile(tree, instrumentation).includes('sendLogRecordsToEvlog'))
      continue;
    tree.write(instrumentation, instrumentationTsWithProtocolChoice);
    const logging = file('src/logging.ts');
    // The test of an older migration can have its own logging.ts here.
    if (generatedFile(tree, logging).includes(todaysDrainOptions))
      replaceText(tree, logging, todaysDrainOptions, drainOptions);
    replaceText(
      tree,
      file('src/env.ts'),
      endpoint,
      `${endpoint}${protocolVariables}`,
    );
    updateJson(
      tree,
      file('package.json'),
      (manifest: { dependencies: Record<string, string> }) => {
        manifest.dependencies['@opentelemetry/exporter-trace-otlp-http'] =
          '0.303.0';
        return manifest;
      },
    );
  }
}
