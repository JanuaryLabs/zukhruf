/** The imports of src/instrumentation.ts as node-app wrote them from 0.8.842 to 0.8.854. */
export const importsWithoutMetrics = `import { startNodeSdk } from '@opentelemetry/sdk-node';
import { timeout, untilAborted } from '@zukhruf/async';

import { lastExportMs, log, resourceAttributes } from './logging.ts';
`;

/** The options that src/instrumentation.ts gave the SDK as node-app wrote them from 0.8.817 to 0.8.854, which sent no metrics. */
export const optionsWithoutMetrics = `        // The libraries to trace, such as new PgInstrumentation().
        instrumentations: [],
        // Traces only: evlog sends the logs.
        metricReaders: [],
`;
