import type { Image } from '../contract.ts';

/** From the stage `manifests`: the stage that installs what the image runs, and the head of the one that builds it. */
export function installStages(packageName: string): string {
  return `
FROM manifests AS dependencies
# npm ci also installs an optional peer that the lockfile holds for a
# devDependency (nx, vite, typescript), so no manifest names one here.
RUN npm pkg delete devDependencies --workspaces --include-workspace-root \\
 && npm ci --omit=dev --ignore-scripts --workspace ${packageName}

FROM manifests AS build
ENV NX_DAEMON=false
RUN npm ci --ignore-scripts
`;
}

export function dockerfile(image: Image): string {
  const { projectRoot, projectName, packageName, port, workspaces, spa } =
    image;
  const manifests = workspaces
    .map((workspace) => `${workspace.replace(/\/+$/, '')}/package.json`)
    .join(' ');
  const buildProjects = spa ? `${projectName},${spa.projectName}` : projectName;
  const spaCopy = spa
    ? `COPY --from=build /workspace/${spa.projectRoot}/dist ./${spa.projectRoot}/dist\n`
    : '';
  // The backend serves the web build that UI_ROOT names (pair).
  const uiRoot = spa ? ` UI_ROOT=/app/${spa.projectRoot}/dist` : '';
  return `# syntax=docker/dockerfile:1
# @zukhruf/nx:node-app writes this file, and @zukhruf/nx:pair writes it again.
# Build from the workspace root: \`nx run ${projectName}:docker:build\`.

FROM node:lts-alpine AS manifests
# The lockfile is the latest npm's; the image's bundled npm can be older and
# resolve peer ranges differently, so it must not decide the tree.
RUN npm install -g npm@latest
WORKDIR /workspace
# npm ci reads only the lockfile, the root manifest, its .npmrc and the
# manifest of each workspace, so a change to any other file reuses the
# installed layer. The manifests are the \`workspaces\` of package.json when
# the generator ran: a new workspace needs its manifest here.
COPY package-lock.json package.json .npmrc ./
COPY --parents ${manifests} ./
${installStages(packageName)}# .dockerignore keeps node_modules, dist, .nx, .git, .env* and generated
# sdk-it output out of the context.
COPY . .
RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects ${buildProjects}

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
