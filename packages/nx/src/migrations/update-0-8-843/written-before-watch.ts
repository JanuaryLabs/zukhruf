import type { ServiceKeys } from '../../generators/compose.ts';
import { variablePrefix } from '../../generators/node-app/image/compose-service.ts';
import type { App } from '../../generators/node-app/node-app.ts';
import { imageTagFor } from '../../generators/node-app/project/package-json.ts';

/** The keys of the service of an app in compose.yml, as node-app 0.8.841 wrote them. */
export function serviceBeforeWatch(
  app: Pick<App, 'projectRoot' | 'name' | 'projectName' | 'port'>,
): ServiceKeys {
  const { projectRoot, name, projectName, port } = app;
  const variable = variablePrefix(name);
  const definition = {
    image: `\${${variable}_IMAGE:-${imageTagFor(projectName)}}`,
    build: {
      context: '.',
      dockerfile: `${projectRoot}/Dockerfile`,
      args: { BUILD_SHA: '${BUILD_SHA:-local}' },
    },
    env_file: [
      {
        path: `\${${variable}_ENV_FILE:-${projectRoot}/.env}`,
        required: false,
      },
    ],
    environment: { HOST: '0.0.0.0', PORT: port },
    ports: [`127.0.0.1:\${${variable}_PORT:-0}:${port}`],
  };
  return { definition };
}

/** The variables that node-app gave serve while it ran the server on the host. An older release gave fewer. */
export const hostServeEnv: Record<string, string> = {
  NODE_ENV: 'production',
  NODE_NO_WARNINGS: '1',
  OTEL_LOG_LEVEL: 'warn',
};

/** The targets of node-app that build and start the image. */
export function dockerTargets(
  app: Pick<App, 'projectRoot' | 'projectName' | 'port'>,
) {
  const { projectRoot, projectName, port } = app;
  const imageTag = imageTagFor(projectName);
  return {
    'docker:build': {
      command: `docker build --file ${projectRoot}/Dockerfile --build-arg BUILD_SHA=$(git rev-parse HEAD) --tag ${imageTag} .`,
      options: { cwd: '{workspaceRoot}' },
    },
    'docker:run': {
      command: `docker run --rm --publish ${port}:${port} ${imageTag}`,
    },
  };
}

/** The line of the Dockerfile that named docker:build. */
export function buildLineBefore(projectName: string): string {
  return `# Build from the workspace root: \`nx run ${projectName}:docker:build\`.\n`;
}

/** The comments of the app's .env.example that said what serve gave the server on the host. */
export const envCommentsBefore = [
  `# Copy to \`.env\` (gitignored). Nx loads this project's \`.env\`, \`.env.<target>\`
# and \`.env.<target>.<configuration>\` into every task it runs here, so
# \`nx run <project>:serve\` needs no dotenv.
`,
  `# Bind address, required. 127.0.0.1, so portless and the web dev proxy always
# reach the server; the image binds 0.0.0.0.
`,
] as const;

/** The end of the comment that pair writes above the UI route of app.ts. */
export const uiCommentBefore = ` Unset, as in
// development, where Vite serves the web, there is no UI route.
`;

/** The last lines of the OTLP variables in src/env.ts, which had no variable for the protocol of the logs alone. */
export const otlpProtocolLines = `  OTEL_EXPORTER_OTLP_PROTOCOL: z
    .enum(['http/json', 'http/protobuf'])
    .optional(),
`;

export const logsProtocolLines = `  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: z
    .enum(['http/json', 'http/protobuf'])
    .optional(),
`;

export const buildShaLinesBefore = `# The commit this image is built from; /api/healthz reports it. docker:build
# passes it, and an image built without it does not start (env.ts).
ARG BUILD_SHA
`;
