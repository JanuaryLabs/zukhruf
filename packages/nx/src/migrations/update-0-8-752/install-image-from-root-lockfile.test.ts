import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import { backendToday } from '../../testing/backend-today.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { changes, generatedFile } from '../../testing/generator-tree.ts';
import installImageFromRootLockfile from './install-image-from-root-lockfile.ts';

const dockerfilePath = 'apps/backend/Dockerfile';
const manifestPath = 'apps/backend/package.json';

/** The Dockerfile that node-app and pair wrote before #10017. */
const dockerfileBefore = `# syntax=docker/dockerfile:1
# @zukhruf/nx:node-app writes this file, and @zukhruf/nx:pair writes it again.
# Build from the workspace root: \`nx run @acme/backend:docker:build\`.

FROM node:lts-alpine AS build
ENV NX_DAEMON=false
# The lockfile is the latest npm's; the image's bundled npm can be older and
# resolve peer ranges differently, so it must not decide the tree.
RUN npm install -g npm@latest
WORKDIR /workspace
# npm ci reads only the lockfile, the root manifest, its .npmrc and the
# manifest of each workspace, so a change to any other file reuses the
# installed layer. The manifests are the \`workspaces\` of package.json when
# the generator ran: a new workspace needs its manifest here.
COPY package-lock.json package.json .npmrc ./
COPY --parents apps/*/package.json packages/*/package.json tools/*/package.json apps/backend/.sdk-it/package.json ./
RUN npm ci --ignore-scripts
# .dockerignore keeps node_modules, dist, .nx, .git, .env* and generated
# sdk-it output out of the context.
COPY . .
RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects @acme/backend,@acme/web \\
 && npx nx run @acme/backend:prune-lockfile

FROM node:lts-alpine AS runtime
# The commit this image is built from; /api/healthz reports it. docker:build
# passes it, and an image built without it does not start (env.ts).
ARG BUILD_SHA
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 BUILD_SHA=$BUILD_SHA UI_ROOT=/app/apps/web/dist
# logging.ts logs each warning as JSON; Node prints no line of its own.
ENV NODE_NO_WARNINGS=1
RUN npm install -g npm@latest
WORKDIR /app
# prune-lockfile writes the runtime manifest (type: module, runtime deps only)
# and a lockfile reduced to that closure.
COPY --from=build /workspace/apps/backend/dist/package.json /workspace/apps/backend/dist/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --from=build /workspace/apps/backend/dist ./apps/backend/dist
COPY --from=build /workspace/apps/web/dist ./apps/web/dist
USER node
EXPOSE 3000
# No \`\${}\` so /bin/sh never sees a substitution; terminus answers /healthz.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "--enable-source-maps", "apps/backend/dist/server.js"]
`;

/** The backend of Meddit on 2026-12-24, with the edits that its people made. */
const meddit = `# syntax=docker/dockerfile:1
# @zukhruf/nx:node-app writes this file, and @zukhruf/nx:pair writes it again.
# Build from the workspace root: \`nx run @meddit/backend:docker:build\`.

FROM node:lts-alpine AS build
ENV NX_DAEMON=false
# The lockfile is the latest npm's; the image's bundled npm can be older and
# resolve peer ranges differently, so it must not decide the tree.
RUN npm install -g npm@latest
WORKDIR /workspace
# npm ci reads only the lockfile, the root manifest, its .npmrc and the
# manifest of each workspace (apps/*, packages/*, tools/*), so a change to
# any other file reuses the installed layer.
COPY package-lock.json package.json .npmrc ./
COPY --parents apps/*/package.json packages/*/package.json tools/*/package.json ./
RUN npm ci --ignore-scripts
# .dockerignore keeps node_modules, dist, .nx, .git, .env* and generated
# sdk-it output out of the context.
COPY . .
RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects @meddit/backend,@meddit/web \\
 && npx nx run @meddit/backend:prune-lockfile

FROM node:lts-alpine AS runtime
# The commit this image is built from; /api/healthz reports it. docker:build
# passes it, and an image built without it does not start (env.ts).
ARG BUILD_SHA
# TEXT2SQL_INDEX_CACHE_DIR: the container's own, so a new container
# introspects the record schema once (apps/backend/src/agent/record/text2sql.ts).
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 BUILD_SHA=$BUILD_SHA UI_ROOT=/app/apps/web/dist TEXT2SQL_INDEX_CACHE_DIR=/tmp/text2sql-index
RUN npm install -g npm@latest
WORKDIR /app
# prune-lockfile writes the runtime manifest (type: module, runtime deps only)
# and a lockfile reduced to that closure.
COPY --from=build /workspace/apps/backend/dist/package.json /workspace/apps/backend/dist/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --from=build /workspace/apps/backend/dist ./apps/backend/dist
COPY --from=build /workspace/apps/web/dist ./apps/web/dist
USER node
EXPOSE 3000
# No \`\${}\` so /bin/sh never sees a substitution; terminus answers /healthz.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
# instrumentation.js starts the OpenTelemetry SDK before server.js imports pg.
CMD ["node", "--enable-source-maps", "--import", "./apps/backend/dist/instrumentation.js", "apps/backend/dist/server.js"]
`;

const medditAfter = `# syntax=docker/dockerfile:1
# @zukhruf/nx:node-app writes this file, and @zukhruf/nx:pair writes it again.
# Build from the workspace root: \`nx run @meddit/backend:docker:build\`.

FROM node:lts-alpine AS manifests
# The lockfile is the latest npm's; the image's bundled npm can be older and
# resolve peer ranges differently, so it must not decide the tree.
RUN npm install -g npm@latest
WORKDIR /workspace
# npm ci reads only the lockfile, the root manifest, its .npmrc and the
# manifest of each workspace (apps/*, packages/*, tools/*), so a change to
# any other file reuses the installed layer.
COPY package-lock.json package.json .npmrc ./
COPY --parents apps/*/package.json packages/*/package.json tools/*/package.json ./

FROM manifests AS dependencies
# npm ci also installs an optional peer that the lockfile holds for a
# devDependency (nx, vite, typescript), so no manifest names one here.
RUN npm pkg delete devDependencies --workspaces --include-workspace-root \\
 && npm ci --omit=dev --ignore-scripts --workspace @meddit/backend

FROM manifests AS build
ENV NX_DAEMON=false
RUN npm ci --ignore-scripts
# .dockerignore keeps node_modules, dist, .nx, .git, .env* and generated
# sdk-it output out of the context.
COPY . .
RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects @meddit/backend,@meddit/web

FROM node:lts-alpine AS runtime
# The commit this image is built from; /api/healthz reports it. docker:build
# passes it, and an image built without it does not start (env.ts).
ARG BUILD_SHA
# TEXT2SQL_INDEX_CACHE_DIR: the container's own, so a new container
# introspects the record schema once (apps/backend/src/agent/record/text2sql.ts).
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 BUILD_SHA=$BUILD_SHA UI_ROOT=/app/apps/web/dist TEXT2SQL_INDEX_CACHE_DIR=/tmp/text2sql-index
WORKDIR /app
COPY --from=dependencies /workspace ./
COPY --from=build /workspace/apps/backend/dist ./apps/backend/dist
COPY --from=build /workspace/apps/web/dist ./apps/web/dist
USER node
EXPOSE 3000
# No \`\${}\` so /bin/sh never sees a substitution; terminus answers /healthz.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
# instrumentation.js starts the OpenTelemetry SDK before server.js imports pg.
CMD ["node", "--enable-source-maps", "--import", "./apps/backend/dist/instrumentation.js", "apps/backend/dist/server.js"]
`;

/** Gives apps/backend the Dockerfile, the package name, and the prune-lockfile that @nx/node wrote. */
function writeBefore(
  tree: Tree,
  dockerfile: string,
  packageName = '@acme/backend',
): void {
  tree.write(dockerfilePath, dockerfile);
  updateJson(
    tree,
    manifestPath,
    (manifest: { nx: { targets: Record<string, unknown> } }) => ({
      ...manifest,
      name: packageName,
      nx: {
        ...manifest.nx,
        targets: {
          ...manifest.nx.targets,
          'prune-lockfile': {
            dependsOn: ['build'],
            cache: true,
            executor: '@nx/js:prune-lockfile',
            outputs: [
              '{workspaceRoot}/apps/backend/dist/package.json',
              '{workspaceRoot}/apps/backend/dist/package-lock.json',
            ],
            options: { buildTarget: 'build' },
          },
        },
      },
    }),
  );
}

test('a backend that has no sdk-it.config.ts any more moves too, and its Dockerfile keeps the edits by hand: its ENV, its --import and its comments', async () => {
  const tree = await backendToday();
  tree.delete('apps/backend/sdk-it.config.ts');
  writeBefore(tree, meddit, '@meddit/backend');

  await installImageFromRootLockfile(tree);

  assert.equal(generatedFile(tree, dockerfilePath), medditAfter);
  assert.equal(
    readManifest(tree, manifestPath).nx.targets['prune-lockfile'],
    undefined,
  );
});

test('a Dockerfile that runs the install scripts in the image stays with its target, and one next step names the file and each edit', async () => {
  const before = 'RUN npm ci --omit=dev --ignore-scripts\n';
  const tree = await backendToday();
  assert.ok(dockerfileBefore.includes(before));
  writeBefore(
    tree,
    dockerfileBefore.replace(before, 'RUN npm ci --omit=dev\n'),
  );
  const untouched = changes(tree);

  const { nextSteps } = await installImageFromRootLockfile(tree);

  assert.deepEqual(changes(tree), untouched);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /apps\/backend\/Dockerfile is not the Dockerfile that node-app wrote, so it stays.* --workspace @acme\/backend\).*take npx nx run @acme\/backend:prune-lockfile out.*COPY --from=dependencies \/workspace \.\/ in place of.*remove the target prune-lockfile from apps\/backend\/package\.json/,
  );
});
