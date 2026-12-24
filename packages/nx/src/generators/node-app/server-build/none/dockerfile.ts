import { buildStages, header } from '../build-stages.ts';
import type { Image } from '../contract.ts';

export function dockerfile(image: Image): string {
  const { projectRoot, projectName, port, spa } = image;
  // The backend serves the web build that UI_ROOT names (pair).
  const uiRoot = spa ? ` UI_ROOT=/app/${spa.projectRoot}/dist` : '';
  return `${header(projectName)}
# The image that runs the server: any with a \`node\` command and a user 1000,
# for example oven/bun:alpine.
ARG RUNTIME=node:lts-alpine

${buildStages(image)}
FROM \${RUNTIME} AS runtime
# The commit this image is built from; /api/healthz reports it. docker:build
# passes it, and an image built without it does not start (env.ts).
ARG BUILD_SHA
ENV NODE_ENV=production HOST=0.0.0.0 PORT=${port} BUILD_SHA=$BUILD_SHA${uiRoot}
# logging.ts logs each warning as JSON; Node prints no line of its own.
ENV NODE_NO_WARNINGS=1
WORKDIR /app
COPY --from=dependencies /workspace ./
# .dockerignore keeps dist out of the context, so each dist here is of this build.
COPY --from=build --parents --exclude=**/node_modules /workspace/./**/dist /workspace/./${projectRoot}/src ./
USER 1000
EXPOSE ${port}
# No \`\${}\` so /bin/sh never sees a substitution; terminus answers /healthz.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "${projectRoot}/src/server.ts"]
`;
}
