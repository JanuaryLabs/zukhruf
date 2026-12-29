import { posix } from 'node:path';

import { jsonOnlyEnv } from '../project/package-json.ts';
import type { Image } from './contract.ts';

/** The lines of the stage `runtime` that keep a line that is not JSON out of the log. */
export const jsonOnlyLines = `# Every line of the log is JSON: logging.ts logs each warning of Node, and the
# OpenTelemetry SDK prints a refused batch as JSON at error.
ENV ${Object.entries(jsonOnlyEnv)
  .map(([variable, value]) => `${variable}=${value}`)
  .join(' ')}
`;

/** The first line of each Dockerfile that a generator writes (ADR 0046). */
export const noSyntaxLine =
  '# No syntax directive: with one, each build asks Docker Hub for the frontend first, also a cached build.\n';

/** The first lines of the Dockerfile. A build argument for a `FROM` goes after them, before the first stage. */
export function header(projectRoot: string): string {
  return `${noSyntaxLine}# @zukhruf/nx:node-app writes this file, and @zukhruf/nx:pair writes it again.
# Build from the workspace root: \`docker compose build ${posix.basename(projectRoot)}\`.
`;
}

/** The build argument of the stage `runtime`. */
export const buildShaLines = `# The commit this image is built from; /api/healthz reports it. An image built
# without it does not start (env.ts).
ARG BUILD_SHA
`;

/** The health check of the server. `compose.yml` gives only its times. */
export const healthcheckLines = `# No \`\${}\` so /bin/sh never sees a substitution.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/api/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
`;

/** The stage that `runtime` starts from, and `watch` through `manifests`, so the server has its health check in both. */
const baseStage = `# The image and the stage of a laptop both start here, so both have the check.
FROM node:lts-alpine AS base
${healthcheckLines}`;

/** The last line of the Dockerfile, in the exec form: `node` with the arguments. */
export function startCommand(args: string[]): string {
  const words = ['node', ...args].map((word) => JSON.stringify(word));
  return `CMD [${words.join(', ')}]`;
}

/** From the stage `manifests`: the stage that installs what the image runs, and the head of the one that gets the source. */
export function installStages(
  packageName: string,
  sourceStage = 'build',
): string {
  return `
FROM manifests AS dependencies
# npm ci also installs an optional peer that the lockfile holds for a
# devDependency (nx, vite, typescript), so no manifest names one here.
RUN npm pkg delete devDependencies --workspaces --include-workspace-root \\
 && npm ci --omit=dev --ignore-scripts --workspace ${packageName}

FROM manifests AS ${sourceStage}
ENV NX_DAEMON=false
RUN npm ci --ignore-scripts
`;
}

/** The stages that end with every build of the image in `/workspace`: `manifests`, `dependencies`, `source` and `build`. With `watch`, the stage of that name comes before `build`, and `base` is the first. */
export function buildStages(
  { projectName, packageName, workspaces, spa }: Image,
  { watch }: { watch: boolean },
): string {
  const manifests = workspaces
    .map((workspace) => `${workspace.replace(/\/+$/, '')}/package.json`)
    .join(' ');
  // The lines of a backend with a client stay as each repo has them.
  const generated = workspaces.some((workspace) =>
    /\/\.sdk-it\/*$/.test(workspace),
  )
    ? ', .env* and generated\n# sdk-it output out of the context'
    : ' and .env* out of the context';
  const buildProjects = spa ? `${projectName},${spa.projectName}` : projectName;
  return `${watch ? `${baseStage}\nFROM base` : 'FROM node:lts-alpine'} AS manifests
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
${installStages(packageName, 'source')}# .dockerignore keeps node_modules, dist, .nx, .git${generated}.
COPY . .
${watch ? watchStages(projectName) : '\nFROM source AS build\n'}RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects ${buildProjects}
`;
}

/** From the stage `source`: the stage of a laptop, and the head of the one that builds the image. */
export function watchStages(projectName: string): string {
  return `
# A laptop runs the source here (compose.yml). It builds only the packages that
# the app imports, so a type error of the app does not stop the start.
FROM source AS watch
RUN NODE_ENV=production npx nx run ${projectName}:build-deps

FROM source AS build
`;
}
