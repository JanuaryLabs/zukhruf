import { parseEnv } from 'node:util';

import type { Tree } from '@nx/devkit';

import { addEnvEntry } from '../../env-file.ts';
import { collectorEndpoint } from '../image/telemetry.ts';
import type { App } from '../node-app.ts';

/**
 * The lines of .env.example that set the environment on each log event. The
 * generator ends the file with them, and a migration adds them to a file
 * that has no DEPLOYMENT_ENVIRONMENT.
 */
export const deploymentEnvironmentEntry = `# The environment on each log event: local, test or production.
DEPLOYMENT_ENVIRONMENT=local
`;

/** What serve and the image give the server of this file: above the first variable, and above HOST. */
export const envComments = [
  `# Copy to \`.env\` (gitignored). In \`serve\` the server gets this one file, by
# compose.yml. Nx loads \`.env.<target>\` too, but only into its other tasks.
`,
  `# Bind address, required. compose.yml and the image set 0.0.0.0 in its place,
# because no published port reaches 127.0.0.1 in a container.
`,
] as const;

/** The lines of .env.example that send the logs, the spans and the metrics to the telemetry of compose.yml. */
export const collectorEntry = `# The OTLP collector that gets the logs, the spans and the metrics, required.
# This one is a service of compose.yml: a process of the host does not reach it.
OTEL_EXPORTER_OTLP_ENDPOINT=${collectorEndpoint}
`;

export function envExample(port: number): string {
  return `${envComments[0]}# Every setup runs under production; no code reads NODE_ENV (ADR 0016).
NODE_ENV=production
PORT=${port}
${envComments[1]}HOST=127.0.0.1
# Comma-separated browser origins allowed to call the API (CORS).
ALLOWED_ORIGINS=
# true prints readable logs; unset prints JSON lines.
LOG_PRETTY=true
${collectorEntry}# The headers that it asks for, such as its token, as name=value,name=value.
# OTEL_EXPORTER_OTLP_HEADERS=
${deploymentEnvironmentEntry}`;
}

/** Adds each variable of a new app that the .env.example does not have. */
export function completeEnvExample(
  tree: Tree,
  { projectRoot, port }: App,
): void {
  const variables = parseEnv(envExample(port));
  for (const [key, value = ''] of Object.entries(variables)) {
    addEnvEntry(tree, `${projectRoot}/.env.example`, key, value);
  }
}
