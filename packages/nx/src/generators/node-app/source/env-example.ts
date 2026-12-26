import { parseEnv } from 'node:util';

import type { Tree } from '@nx/devkit';

import { addEnvEntry } from '../../env-file.ts';
import type { App } from '../node-app.ts';

/**
 * The lines of .env.example that set the environment on each log event. The
 * generator ends the file with them, and a migration adds them to a file
 * that has no DEPLOYMENT_ENVIRONMENT.
 */
export const deploymentEnvironmentEntry = `# The environment on each log event: local, test or production.
DEPLOYMENT_ENVIRONMENT=local
`;

export function envExample(port: number, name: string): string {
  return `# Copy to \`.env\` (gitignored). Nx loads this project's \`.env\`, \`.env.<target>\`
# and \`.env.<target>.<configuration>\` into every task it runs here, so
# \`nx run <project>:serve\` needs no dotenv.
# Every setup runs under production; no code reads NODE_ENV (ADR 0016).
NODE_ENV=production
PORT=${port}
# Bind address, required. 127.0.0.1, so portless and the web dev proxy always
# reach the server; the image binds 0.0.0.0.
HOST=127.0.0.1
# Comma-separated browser origins allowed to call the API (CORS).
ALLOWED_ORIGINS=
# The folder of the log files. Unset writes no log file.
LOG_DIR=.evlog/logs/${name}
# true prints readable logs; unset prints JSON lines.
LOG_PRETTY=true
# The OTLP collector that gets the spans. Unset sends none.
# OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
# The headers that it asks for, such as its token, as name=value,name=value.
# OTEL_EXPORTER_OTLP_HEADERS=
${deploymentEnvironmentEntry}`;
}

/** Adds each variable of a new app that the .env.example does not have. */
export function completeEnvExample(
  tree: Tree,
  { projectRoot, name, port }: App,
): void {
  const variables = parseEnv(envExample(port, name));
  for (const [key, value = ''] of Object.entries(variables)) {
    addEnvEntry(tree, `${projectRoot}/.env.example`, key, value);
  }
}
