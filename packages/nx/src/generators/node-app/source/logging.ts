export function loggingTs(name: string): string {
  return `import { FileSink, serverPreset } from '@zukhruf/evlog';
import { traceContext } from '@zukhruf/evlog/opentelemetry';
import { defineEvlog, initLogger, log, toLoggerConfig } from 'evlog';

// This module is imported by env.ts (to report validation failures), so it
// runs before the environment is validated and reads the raw variables. The
// log files go to LOG_DIR when it is set.
const logDir = process.env.LOG_DIR;
const file =
  logDir === undefined
    ? undefined
    : new FileSink({
        directory: logDir,
        maxFiles: 7,
        maxBytesPerFile: 10 * 1024 * 1024,
      });

export const service = '${name}';

// serverPreset() sets the level from the status and redacts secrets.
export const config = defineEvlog({
  extends: serverPreset(),
  service,
  env: {
    environment: process.env.DEPLOYMENT_ENVIRONMENT,
    commitHash: process.env.BUILD_SHA,
    // evlog gives it to an error tracker as the release.
    version: process.env.BUILD_SHA,
  },
  // Readable logs when LOG_PRETTY is true, JSON lines otherwise.
  pretty: process.env.LOG_PRETTY === 'true',
  plugins: [traceContext(), ...(file === undefined ? [] : [file.plugin()])],
  // evlog globs: \`*\` stops at \`/\`, \`**\` crosses it.
  exclude: ['/api/healthz', '/assets/**'],
});

initLogger(toLoggerConfig(config));

// A warning of Node or of a package, such as the logs that a sink dropped.
// NODE_NO_WARNINGS=1, in serve and in the image, stops Node's own line on
// stderr, which is not JSON.
process.on('warning', (warning) => {
  log.warn({ event: 'process.warning', error: warning });
});

export async function flushLogs(): Promise<void> {
  await file?.flush();
}

export { log } from 'evlog';
`;
}
