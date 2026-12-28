import assert from 'node:assert/strict';
import { join } from 'node:path';

import { type Tree, readJson, readJsonFile, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import pairGenerator from '../../generators/pair/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { changes, generatedFile } from '../../testing/generator-tree.ts';
import { removeOpentelemetry } from '../../testing/remove-opentelemetry.ts';
import { restoreServeWithoutPull } from '../../testing/restore-serve-without-pull.ts';
import startBackendsWithOpentelemetry from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import sendBackendLogsOverOtlp from '../update-0-8-842/send-backend-logs-over-otlp.ts';
import serveBackendsInCompose from '../update-0-8-843/serve-backends-in-compose.ts';
import addLocalTelemetry from '../update-0-8-844/add-local-telemetry.ts';
import addHealthcheckToWatchStage from '../update-0-8-853/add-healthcheck-to-watch-stage.ts';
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

/** The server of the semantic layer on 2026-12-24, which installs from the root lockfile by hand. */
const semanticLayer = `# syntax=docker/dockerfile:1
# @zukhruf/nx:node-app writes this file, and @zukhruf/nx:pair writes it again.
# Build from the workspace root.

# The image that runs the server: any that has a \`node\` command and a user 1000.
ARG RUNTIME=node:lts-alpine

FROM node:lts-alpine AS build
ENV NX_DAEMON=false
# The image's bundled npm can be older than the lockfile's and resolve peer
# ranges differently.
RUN npm install -g npm@latest
WORKDIR /workspace
# Manifests only, so another file's change reuses the installed layer. A new
# workspace outside these globs needs its manifest here.
COPY package-lock.json package.json .npmrc ./
COPY --parents apps/*/package.json packages/*/package.json tools/*/package.json apps/server/.sdk-it/package.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts
COPY . .
RUN NODE_ENV=production npx nx run server:build

FROM node:lts-alpine AS dependencies
RUN npm install -g npm@latest
WORKDIR /app
# npm ci checks the lockfile against every workspace manifest, so each is here.
COPY package-lock.json package.json .npmrc ./
COPY --parents apps/*/package.json packages/*/package.json tools/*/package.json apps/server/.sdk-it/package.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts --workspace @workspace/server

FROM \${RUNTIME}
# An image built without it does not start (env.ts).
ARG BUILD_SHA
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3100 BUILD_SHA=$BUILD_SHA
# MCP_RESOURCE_URL is production's, which a slot swap carries the image to: any
# other slot that serves MCP sign-in sets its own as a slot setting.
ENV WAREHOUSE_VECTOR_INDEX=diskann \\
  WAREHOUSE_READER_USER=mcp_reader \\
  OPENAI_BASE_URL=https://api.openai.com/v1 \\
  EMBEDDING_MODEL=text-embedding-3-small \\
  EMBEDDING_DIMENSIONS=1536 \\
  SOURCE_POLL_INTERVAL_MS=30000 \\
  OAUTH_ISSUER=https://daai.us.auth0.com/ \\
  MCP_RESOURCE_URL=https://datahub.deliveryassociates.com/mcp \\
  WIDGETS_DIR=/app/packages/widgets/dist/widget \\
  SKILLS_DIR=/app/plugins/datahub/skills
WORKDIR /app
COPY --from=dependencies /app ./
COPY --from=build --parents /workspace/./packages/*/dist /workspace/./apps/server/src /workspace/./plugins/datahub/skills ./
USER 1000
EXPOSE 3100
# No \`\${}\`, so /bin/sh never sees a substitution.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
# The 'warning' event still fires, and startup.ts logs it.
ENV NODE_NO_WARNINGS=1
CMD ["node", "apps/server/src/server.ts"]
`;

const pairedWithWeb = async (tree: Tree) => {
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
};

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

test('a paired backend gets the Dockerfile and the package.json that node-app and pair write now, and a second run changes nothing', async () => {
  const today = await backendToday(pairedWithWeb);
  const tree = await backendToday(pairedWithWeb);
  for (const workspace of [today, tree]) restoreServeWithoutPull(workspace);
  removeOpentelemetry(tree);
  writeBefore(tree, dockerfileBefore);

  const { nextSteps } = await installImageFromRootLockfile(tree);
  const migrated = changes(tree);
  const { nextSteps: again } = await installImageFromRootLockfile(tree);
  const afterTwoRuns = changes(tree);
  // The migration of 0.8.817 then brings the OpenTelemetry start.
  await startBackendsWithOpentelemetry(tree);
  // That of 0.8.841 moves the log and the stop.
  await sendBackendLogsOverOtlp(tree);
  // That of 0.8.842 moves serve into the stack and takes the docker targets out.
  await serveBackendsInCompose(tree);
  await addLocalTelemetry(tree);
  // That of 0.8.853 gives the stage of a laptop the health check.
  await addHealthcheckToWatchStage(tree);

  assert.equal(
    generatedFile(tree, dockerfilePath),
    generatedFile(today, dockerfilePath),
  );
  assert.deepEqual(readJson(tree, manifestPath), readJson(today, manifestPath));
  assert.deepEqual(nextSteps, [
    'install-image-from-root-lockfile: apps/backend/Dockerfile installs the packages of the backend from the root lockfile',
  ]);
  assert.deepEqual(afterTwoRuns, migrated);
  assert.deepEqual(again, []);
});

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

test('a Dockerfile that already installs from the root lockfile stays, with no next step', async () => {
  const tree = await backendToday();
  tree.write(dockerfilePath, semanticLayer);
  const before = changes(tree);

  const { nextSteps } = await installImageFromRootLockfile(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

void test.each(
  [
    {
      change: 'runs the install scripts in the image',
      before: 'RUN npm ci --omit=dev --ignore-scripts\n',
      after: 'RUN npm ci --omit=dev\n',
    },
    {
      change: 'copies the tree before npm ci, as the first node-app did',
      before: 'RUN npm ci --ignore-scripts\n',
      after: 'COPY . .\nRUN npm ci --ignore-scripts\n',
    },
    {
      change: 'reads the pruned manifest a second time',
      before: 'USER node\n',
      after:
        'COPY --from=build /workspace/apps/backend/dist/package.json ./deployed.json\nUSER node\n',
    },
    {
      change: 'has a stage named dependencies',
      before: 'FROM node:lts-alpine AS runtime\n',
      after: 'FROM alpine AS dependencies\nFROM node:lts-alpine AS runtime\n',
    },
  ],
  ({ change, before, after }) =>
    test(`a Dockerfile that ${change} stays with its target, and one next step names the file and each edit`, async () => {
      const tree = await backendToday();
      assert.ok(dockerfileBefore.includes(before));
      writeBefore(tree, dockerfileBefore.replace(before, after));
      const untouched = changes(tree);

      const { nextSteps } = await installImageFromRootLockfile(tree);

      assert.deepEqual(changes(tree), untouched);
      assert.equal(nextSteps.length, 1);
      assert.match(
        nextSteps[0] ?? '',
        /apps\/backend\/Dockerfile is not the Dockerfile that node-app wrote, so it stays.* --workspace @acme\/backend\).*take npx nx run @acme\/backend:prune-lockfile out.*COPY --from=dependencies \/workspace \.\/ in place of.*remove the target prune-lockfile from apps\/backend\/package\.json/,
      );
    }),
);

test('a prune-lockfile that another target runs stays, named in a next step', async () => {
  const tree = await backendToday();
  writeBefore(tree, dockerfileBefore);
  updateJson(
    tree,
    manifestPath,
    (manifest: { nx: { targets: Record<string, unknown> } }) => {
      manifest.nx.targets['deploy'] = { dependsOn: ['prune-lockfile'] };
      return manifest;
    },
  );

  const { nextSteps } = await installImageFromRootLockfile(tree);

  assert.partialDeepStrictEqual(
    readManifest(tree, manifestPath).nx.targets['prune-lockfile'],
    { executor: '@nx/js:prune-lockfile' },
  );
  assert.doesNotMatch(generatedFile(tree, dockerfilePath), /prune-lockfile/);
  assert.match(
    nextSteps[1] ?? '',
    /the target prune-lockfile of apps\/backend\/package\.json stays/,
  );
});

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['install-image-from-root-lockfile']?.implementation,
    './dist/migrations/update-0-8-752/install-image-from-root-lockfile.js',
  );
});
