import { buildStages, header } from '../build-stages.ts';
import type { Image } from '../contract.ts';

export function dockerfile(image: Image): string {
  const { projectRoot, projectName, port, spa } = image;
  const spaCopy = spa
    ? `COPY --from=build /workspace/${spa.projectRoot}/dist ./${spa.projectRoot}/dist\n`
    : '';
  // The backend serves the web build that UI_ROOT names (pair).
  const uiRoot = spa ? ` UI_ROOT=/app/${spa.projectRoot}/dist` : '';
  return `${header(projectName)}
${buildStages(image)}
FROM node:lts-alpine AS runtime
# The commit this image is built from; /api/healthz reports it. docker:build
# passes it, and an image built without it does not start (env.ts).
ARG BUILD_SHA
ENV NODE_ENV=production HOST=0.0.0.0 PORT=${port} BUILD_SHA=$BUILD_SHA${uiRoot}
# logging.ts logs each warning as JSON; Node prints no line of its own.
ENV NODE_NO_WARNINGS=1
WORKDIR /app
COPY --from=dependencies /workspace ./
COPY --from=build /workspace/${projectRoot}/dist ./${projectRoot}/dist
${spaCopy}USER node
EXPOSE ${port}
# No \`\${}\` so /bin/sh never sees a substitution; terminus answers /healthz.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "--enable-source-maps", "${projectRoot}/dist/server.js"]
`;
}
