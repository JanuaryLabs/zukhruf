import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson, writeJson } from '@nx/devkit';

import authGenerator from '../../generators/auth/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { deploymentEnvironmentEntry } from '../../generators/node-app/source/env-example.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import sdkItGenerator from '../../generators/sdk-it/generator.ts';
import { type Stack, backendAlone } from '../../testing/backend-today.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { removeOpentelemetry } from '../../testing/remove-opentelemetry.ts';
import moveBackendsToZukhrufEvlog from './move-backends-to-zukhruf-evlog.ts';
import {
  appTsBefore,
  envTsBefore,
  loggingTsBefore,
  serverTsBefore,
  uiRouteTsBefore,
} from './written-before-evlog.ts';

const name = 'move-backends-to-zukhruf-evlog';
const uiRoutePath = 'apps/backend/src/routes/ui.route.ts';

interface Manifest {
  dependencies?: Record<string, string>;
}

const fullStack: Stack = async (tree) => {
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(tree, {
    backend: 'apps/backend',
    db: 'packages/db',
    web: 'apps/web',
  });
};

const serverPath = 'apps/backend/src/server.ts';

/** src/server.ts of then, with the lines that prisma added. */
const serverTsWithPrisma = serverTsBefore
  .replace("import './startup.ts';", "import { prisma } from './startup.ts';")
  .replace(
    "'server.shutdown.started' });\n",
    "'server.shutdown.started' });\n    await prisma.$disconnect();\n",
  );

/**
 * A workspace as the generators wrote it before #6701: node-app's files,
 * manifest and env files of then, and the other generators run over them.
 */
async function beforeEvlog(stack: Stack): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
  const serverToday = generatedFile(tree, serverPath);
  removeOpentelemetry(tree);
  tree.write('apps/backend/src/app.ts', appTsBefore);
  tree.write('apps/backend/src/env.ts', envTsBefore(3000));
  tree.write('apps/backend/src/logging.ts', loggingTsBefore('backend'));
  // prisma of today wires only the server.ts of today.
  tree.write(serverPath, serverToday);
  updateJson(tree, 'apps/backend/package.json', (manifest: Manifest) => {
    delete manifest.dependencies?.['@zukhruf/evlog'];
    return manifest;
  });
  for (const path of ['apps/backend/.env.example', 'apps/backend/.env']) {
    const content = tree.read(path, 'utf-8') ?? '';
    assert.ok(content.endsWith(deploymentEnvironmentEntry), path);
    tree.write(path, content.slice(0, -deploymentEnvironmentEntry.length));
  }
  // pair and auth of today read it.
  tree.write('.env.example', 'BACKEND_PORT=3000\n');
  await stack(tree);
  tree.write(
    serverPath,
    generatedFile(tree, serverPath).includes('prisma.$disconnect()')
      ? serverTsWithPrisma
      : serverTsBefore,
  );
  if (tree.exists(uiRoutePath)) tree.write(uiRoutePath, uiRouteTsBefore);
  return tree;
}

/** The Dockerfile that node-app 0.8.638 wrote, the last one before this migration. */
const dockerfileOf638 = `# syntax=docker/dockerfile:1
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
RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects @acme/backend \\
 && npx nx run @acme/backend:prune-lockfile

FROM node:lts-alpine AS runtime
# The commit this image is built from; /api/healthz reports it. docker:build
# passes it, and an image built without it does not start (env.ts).
ARG BUILD_SHA
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 BUILD_SHA=$BUILD_SHA
RUN npm install -g npm@latest
WORKDIR /app
# prune-lockfile writes the runtime manifest (type: module, runtime deps only)
# and a lockfile reduced to that closure.
COPY --from=build /workspace/apps/backend/dist/package.json /workspace/apps/backend/dist/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --from=build /workspace/apps/backend/dist ./apps/backend/dist
USER node
EXPOSE 3000
# No \`\${}\` so /bin/sh never sees a substitution; terminus answers /healthz.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "--enable-source-maps", "apps/backend/dist/server.js"]
`;

/**
 * The backend of node-app 0.8.638, as literals: its sources, its Dockerfile,
 * and of its package.json the parts that this migration reads.
 */
function backendOf638(files: { dockerfile: string; logging: string }): Tree {
  const tree = generatorTree();
  updateJson(tree, 'package.json', (manifest: Manifest) => ({
    ...manifest,
    workspaces: ['apps/*'],
  }));
  tree.write('apps/backend/src/app.ts', appTsBefore);
  tree.write('apps/backend/src/env.ts', envTsBefore(3000));
  tree.write('apps/backend/src/logging.ts', files.logging);
  tree.write('apps/backend/src/server.ts', serverTsBefore);
  tree.write('apps/backend/Dockerfile', files.dockerfile);
  writeJson(tree, 'apps/backend/package.json', {
    name: '@acme/backend',
    nx: {
      targets: {
        serve: {
          dependsOn: ['^build'],
          options: { env: { NODE_ENV: 'production' } },
        },
      },
    },
    dependencies: {
      '@sdk-it/hono': '0.53.14',
      evlog: '2.40.1',
      hono: '5.0.3',
    },
  });
  return tree;
}

test('a backend whose logging.ts a person changed gets no NODE_NO_WARNINGS, which would lose the warnings that nothing logs', async () => {
  const tree = backendOf638({
    dockerfile: dockerfileOf638,
    logging: `${loggingTsBefore('backend')}\nexport const mine = 1;\n`,
  });
  const before = changes(tree);

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, [
    `${name}: apps/backend/src/logging.ts is not the logging.ts node-app wrote`,
    `${name}: apps/backend stays on its own evlog setup; move it to @zukhruf/evlog by hand, as node-app writes it now`,
  ]);
});

test('an app.ts that lost the lines node-app wrote leaves the whole backend as it is, and is named in a next step', async () => {
  const tree = await beforeEvlog(backendAlone);
  tree.write(
    'apps/backend/src/app.ts',
    appTsBefore.replace(
      '  evlog(evlogMiddlewareOptions),\n',
      "  evlog({ ...evlogMiddlewareOptions, exclude: ['/api/metrics'] }),\n",
    ),
  );
  const before = changes(tree);

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, [
    `${name}: apps/backend/src/app.ts lost the lines node-app wrote`,
    `${name}: apps/backend stays on its own evlog setup; move it to @zukhruf/evlog by hand, as node-app writes it now`,
  ]);
});

test('a module that imports logError from logging.ts leaves the whole backend as it is, and is named in a next step with its line', async () => {
  const tree = await beforeEvlog(fullStack);
  const edited = uiRouteTsBefore.replace(
    '    process.exit(1);\n  }\n}\n',
    '    process.exit(2);\n  }\n}\n',
  );
  tree.write(uiRoutePath, edited);
  const line =
    edited.split('\n').findIndex((text) => text.includes('logError }')) + 1;
  const before = changes(tree);

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, [
    `${name}: ${uiRoutePath}:${line} imports an export that logging.ts of @zukhruf/evlog has not`,
    `${name}: apps/backend stays on its own evlog setup; move it to @zukhruf/evlog by hand, as node-app writes it now`,
  ]);
});
