import { type Tree, updateJson } from '@nx/devkit';

import {
  instrumentationTsWithResource,
  loggingTsWithFile,
  stopWithLogsFirst,
} from '../migrations/update-0-8-842/written-before-otlp-logs.ts';
import { replaceIn } from './replace-in.ts';
import { restoreHostServe } from './restore-host-serve.ts';

const root = 'apps/backend';

/**
 * Brings the backend that today's node-app wrote in `apps/backend` back to the
 * one of 0.8.840, which wrote its log to a file in LOG_DIR, sent only its
 * spans, and served on the host. Its package.json keeps the dependency that
 * send-runtime-metrics adds.
 */
export function restoreLogFile(tree: Tree): void {
  restoreHostServe(tree);
  tree.write(`${root}/src/logging.ts`, loggingTsWithFile('backend'));
  tree.write(`${root}/src/instrumentation.ts`, instrumentationTsWithResource);
  replaceIn(tree, 'src/server.ts', [
    [
      `    // Before the logs: it logs a failed export.
    await shutdownTelemetry();
    await flushLogs();
`,
      stopWithLogsFirst,
    ],
  ]);
  updateJson(
    tree,
    `${root}/package.json`,
    (manifest: { dependencies: Record<string, string> }) => {
      delete manifest.dependencies['@zukhruf/async'];
      return manifest;
    },
  );
  replaceIn(tree, 'src/env.ts', [
    [
      `  // Node environment, production in every setup (ADR 0016). \`true\` for
  // readable logs (unset: JSON lines).
  DEPLOYMENT_ENVIRONMENT: z.enum(['local', 'test', 'production']),
`,
      `  // Node environment, production in every setup (ADR 0016). The folder of the
  // log files (unset: no file), and \`true\` for readable logs (unset: JSON
  // lines).
  DEPLOYMENT_ENVIRONMENT: z.enum(['local', 'test', 'production']),
  LOG_DIR: z.string().min(1).optional(),
`,
    ],
    [
      `  // The OTLP collector of the logs and the spans (unset: neither is sent).
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  // The SDK also takes grpc, over which evlog sends no log.
  OTEL_EXPORTER_OTLP_PROTOCOL: z
    .enum(['http/json', 'http/protobuf'])
    .optional(),
`,
      `  // The OTLP collector of the spans (unset: no tracing). instrumentation.ts
  // reads it, and so does the OpenTelemetry SDK, which reads each other OTEL_*
  // variable itself.
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
`,
    ],
  ]);
  for (const file of ['.env.example', '.env'])
    replaceIn(tree, file, [
      [
        '# true prints readable logs; unset prints JSON lines.\n',
        '# The folder of the log files. Unset writes no log file.\nLOG_DIR=.evlog/logs/backend\n# true prints readable logs; unset prints JSON lines.\n',
      ],
      [
        '# The OTLP collector that gets the logs and the spans. Unset sends neither.\n',
        '# The OTLP collector that gets the spans. Unset sends none.\n',
      ],
    ]);
}
