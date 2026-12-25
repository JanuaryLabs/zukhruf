import { silencedWarningsEnv } from '../project/package-json.ts';
import type { Image } from './contract.ts';

/** The lines of the stage `runtime` that stop Node's own line for a warning, which logging.ts logs. */
export const silencedWarnings = {
  comment:
    '# logging.ts logs each warning as JSON; Node prints no line of its own.',
  instruction: `ENV ${Object.entries(silencedWarningsEnv)
    .map(([variable, value]) => `${variable}=${value}`)
    .join(' ')}`,
};

/** The first lines of the Dockerfile. A build argument for a `FROM` goes after them, before the first stage. */
export function header(projectName: Image['projectName']): string {
  return `# syntax=docker/dockerfile:1
# @zukhruf/nx:node-app writes this file, and @zukhruf/nx:pair writes it again.
# Build from the workspace root: \`nx run ${projectName}:docker:build\`.
`;
}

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

/** The stages that end with every build of the image in `/workspace`: `manifests`, `dependencies` and `build`. */
export function buildStages({
  projectName,
  packageName,
  workspaces,
  spa,
}: Image): string {
  const manifests = workspaces
    .map((workspace) => `${workspace.replace(/\/+$/, '')}/package.json`)
    .join(' ');
  const buildProjects = spa ? `${projectName},${spa.projectName}` : projectName;
  return `FROM node:lts-alpine AS manifests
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
`;
}
