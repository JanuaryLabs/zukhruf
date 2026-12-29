import assert from 'node:assert/strict';

import { type Tree, readJson, updateJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import authGenerator from '../../generators/auth/generator.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { deploymentEnvironmentEntry } from '../../generators/node-app/source/env-example.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import sdkItGenerator from '../../generators/sdk-it/generator.ts';
import { appPackageVersions } from '../../generators/versions.ts';
import {
  type Stack,
  backendAlone,
  backendToday,
} from '../../testing/backend-today.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { removeOpentelemetry } from '../../testing/remove-opentelemetry.ts';
import { restoreLogFile } from '../../testing/restore-log-file.ts';
import { restoreServeWithoutPull } from '../../testing/restore-serve-without-pull.ts';
import exit1AfterACrash from '../update-0-8-680/exit-1-after-a-crash.ts';
import serveBackendsOnNode from '../update-0-8-730/serve-backends-on-node.ts';
import correctStrictLintFindings from '../update-0-8-759/correct-strict-lint-findings.ts';
import startBackendsWithOpentelemetry from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import sendBackendLogsOverOtlp from '../update-0-8-842/send-backend-logs-over-otlp.ts';
import serveBackendsInCompose from '../update-0-8-843/serve-backends-in-compose.ts';
import addLocalTelemetry from '../update-0-8-844/add-local-telemetry.ts';
import type { ProjectManifest } from '../workspace.ts';
import {
  answeringRouteImport,
  answeringRouteStep,
} from './move-backends-to-hono-5.ts';
import moveBackendsToZukhrufEvlog from './move-backends-to-zukhruf-evlog.ts';
import {
  appTsBefore,
  envTsBefore,
  loggingTsBefore,
  serverTsBefore,
  uiRouteTsBefore,
} from './written-before-evlog.ts';

const name = 'move-backends-to-zukhruf-evlog';
const sources = [
  'apps/backend/src/logging.ts',
  'apps/backend/src/app.ts',
  'apps/backend/src/env.ts',
  'apps/backend/src/server.ts',
];
const uiRoutePath = 'apps/backend/src/routes/ui.route.ts';
const alreadyNamedStep = `${name}: apps/backend/Dockerfile already names NODE_NO_WARNINGS, so it stays; check by hand that its last stage sets it as ENV NODE_NO_WARNINGS=1 does: the new logging.ts logs each Node warning as an event, and without the variable Node prints each one a second time`;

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

function serveOf(tree: Tree): unknown {
  return readJson<ProjectManifest>(tree, 'apps/backend/package.json').nx
    ?.targets?.serve;
}

function read(tree: Tree, path: string): string | null {
  return tree.read(path, 'utf-8');
}

test('a backend that gets the listener for process warnings also gets NODE_NO_WARNINGS in serve and in the image, and the @opentelemetry/api that logging.ts needs, and a second run changes nothing', async () => {
  const tree = backendOf638({
    dockerfile: dockerfileOf638,
    logging: loggingTsBefore('backend'),
  });

  await moveBackendsToZukhrufEvlog(tree);
  const afterOneRun = changes(tree);
  await moveBackendsToZukhrufEvlog(tree);

  assert.match(
    read(tree, 'apps/backend/src/logging.ts') ?? '',
    /^process\.on\('warning'/m,
  );
  assert.deepEqual(serveOf(tree), {
    dependsOn: ['^build'],
    options: { env: { NODE_ENV: 'production', NODE_NO_WARNINGS: '1' } },
  });
  assert.equal(
    readJson<Manifest>(tree, 'apps/backend/package.json').dependencies?.[
      '@opentelemetry/api'
    ],
    appPackageVersions['@opentelemetry/api'],
  );
  assert.equal(
    read(tree, 'apps/backend/Dockerfile'),
    dockerfileOf638.replace(
      ' BUILD_SHA=$BUILD_SHA\n',
      () => ` BUILD_SHA=$BUILD_SHA
# logging.ts logs each warning as JSON; Node prints no line of its own.
ENV NODE_NO_WARNINGS=1
`,
    ),
  );
  assert.deepEqual(changes(tree), afterOneRun);
});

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

test('a Dockerfile that a person changed gets NODE_NO_WARNINGS when it still has the ENV line of node-app, with more variables on it', async () => {
  const dockerfile = dockerfileOf638.replace(
    ' BUILD_SHA=$BUILD_SHA\n',
    () => ' BUILD_SHA=$BUILD_SHA CACHE_DIR=/tmp/cache\n',
  );
  const tree = backendOf638({
    dockerfile,
    logging: loggingTsBefore('backend'),
  });

  await moveBackendsToZukhrufEvlog(tree);

  assert.match(
    read(tree, 'apps/backend/Dockerfile') ?? '',
    / CACHE_DIR=\/tmp\/cache\n#.*\nENV NODE_NO_WARNINGS=1\nRUN npm install/,
  );
});

test('a backend whose Dockerfile lost the ENV line of node-app moves with NODE_NO_WARNINGS in serve, and a next step names the line that its Dockerfile needs', async () => {
  const expected = await backendToday(backendAlone);
  // The migration of 0.8.841 then removes the log file.
  restoreLogFile(expected);
  const dockerfile = dockerfileOf638.replace(
    'ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 ',
    'ENV PORT=8080 ',
  );
  const tree = backendOf638({
    dockerfile,
    logging: loggingTsBefore('backend'),
  });

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

  assert.equal(
    read(tree, 'apps/backend/src/logging.ts'),
    read(expected, 'apps/backend/src/logging.ts'),
  );
  assert.deepEqual(serveOf(tree), {
    dependsOn: ['^build'],
    options: { env: { NODE_ENV: 'production', NODE_NO_WARNINGS: '1' } },
  });
  assert.equal(read(tree, 'apps/backend/Dockerfile'), dockerfile);
  assert.deepEqual(nextSteps, [
    `${name}: apps/backend imports @zukhruf/evlog`,
    `${name}: apps/backend/Dockerfile has not one whole ENV line of node-app in its last stage, so it stays; add ENV NODE_NO_WARNINGS=1 to that stage by hand: the new logging.ts logs each Node warning as an event, and without the variable Node prints each one a second time`,
  ]);
});

void test.each(
  [
    { blank: 'a space', lineEnd: ' \n' },
    { blank: 'a CR', lineEnd: '\r\n' },
  ],
  ({ blank, lineEnd }) =>
    test(`a Dockerfile whose ENV line of node-app goes on after a backslash and ${blank} stays, with a next step`, async () => {
      const dockerfile = dockerfileOf638.replace(
        ' BUILD_SHA=$BUILD_SHA\n',
        () =>
          ` BUILD_SHA=$BUILD_SHA \\${lineEnd}    CACHE_DIR=/tmp/cache${lineEnd}`,
      );
      const tree = backendOf638({
        dockerfile,
        logging: loggingTsBefore('backend'),
      });

      const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

      assert.equal(read(tree, 'apps/backend/Dockerfile'), dockerfile);
      assert.match(
        nextSteps[1] ?? '',
        /Dockerfile has not one whole ENV line of node-app in its last stage/,
      );
    }),
);

test('a Dockerfile with CRLF line ends gets NODE_NO_WARNINGS on lines that end in CRLF', async () => {
  const tree = backendOf638({
    dockerfile: dockerfileOf638.replaceAll('\n', '\r\n'),
    logging: loggingTsBefore('backend'),
  });

  await moveBackendsToZukhrufEvlog(tree);

  const migrated = read(tree, 'apps/backend/Dockerfile') ?? '';
  assert.match(
    migrated,
    / BUILD_SHA=\$BUILD_SHA\r\n#.*\r\nENV NODE_NO_WARNINGS=1\r\nRUN npm install/,
  );
  assert.doesNotMatch(migrated, /[^\r]\n/);
});

test('a NODE_NO_WARNINGS that serve and the Dockerfile set already keeps its value, and a next step names the Dockerfile', async () => {
  const dockerfile = dockerfileOf638.replace(
    ' BUILD_SHA=$BUILD_SHA\n',
    () => ' BUILD_SHA=$BUILD_SHA\nENV NODE_NO_WARNINGS=0\n',
  );
  const tree = backendOf638({
    dockerfile,
    logging: loggingTsBefore('backend'),
  });
  const serve = {
    options: { env: { NODE_ENV: 'production', NODE_NO_WARNINGS: '0' } },
  };
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: ProjectManifest) => ({
      ...manifest,
      nx: { targets: { serve } },
    }),
  );

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

  assert.deepEqual(serveOf(tree), serve);
  assert.equal(read(tree, 'apps/backend/Dockerfile'), dockerfile);
  assert.deepEqual(nextSteps, [
    `${name}: apps/backend imports @zukhruf/evlog`,
    alreadyNamedStep,
  ]);
});

void test.each(
  [
    {
      form: 'on a continued line of a later ENV',
      above: '',
      below: 'ENV CACHE_DIR=/tmp/cache \\ \n    NODE_NO_WARNINGS=0\n',
    },
    {
      form: 'below a comment in a continued ENV above that of node-app',
      above: 'ENV A=1 \\\n# my note\n  NODE_NO_WARNINGS=0\n',
      below: '',
    },
    {
      form: 'only in a comment in a continued ENV',
      above: '',
      below: 'ENV A=1 \\\n# NODE_NO_WARNINGS=1 hides too much\n  B=2\n',
    },
    {
      form: 'in the instruction of node-app without its comment',
      above: '',
      below: 'ENV NODE_NO_WARNINGS=1\n',
    },
    {
      form: 'again below the lines of node-app, with a value that wins',
      above: '',
      below: `# logging.ts logs each warning as JSON; Node prints no line of its own.
ENV NODE_NO_WARNINGS=1
ENV NODE_NO_WARNINGS=0
`,
    },
  ],
  ({ form, above, below }) =>
    test(`a Dockerfile that names NODE_NO_WARNINGS ${form} stays, and a next step names it`, async () => {
      const dockerfile = dockerfileOf638.replace(
        /^ENV NODE_ENV=.*\n/m,
        (envLine) => `${above}${envLine}${below}`,
      );
      const tree = backendOf638({
        dockerfile,
        logging: loggingTsBefore('backend'),
      });

      const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

      assert.equal(read(tree, 'apps/backend/Dockerfile'), dockerfile);
      assert.deepEqual(nextSteps, [
        `${name}: apps/backend imports @zukhruf/evlog`,
        alreadyNamedStep,
      ]);
    }),
);

void test.each(
  [
    { lineEnds: 'LF', lineEnd: '\n' },
    { lineEnds: 'CRLF', lineEnd: '\r\n' },
  ],
  ({ lineEnds, lineEnd }) =>
    test(`a Dockerfile that has the lines of node-app for NODE_NO_WARNINGS stays, with no next step, with ${lineEnds} line ends`, async () => {
      const dockerfile = dockerfileOf638
        .replace(
          ' BUILD_SHA=$BUILD_SHA\n',
          () => ` BUILD_SHA=$BUILD_SHA
# logging.ts logs each warning as JSON; Node prints no line of its own.
ENV NODE_NO_WARNINGS=1
`,
        )
        .replaceAll('\n', lineEnd);
      const tree = backendOf638({
        dockerfile,
        logging: loggingTsBefore('backend'),
      });

      const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

      assert.equal(read(tree, 'apps/backend/Dockerfile'), dockerfile);
      assert.deepEqual(nextSteps, [
        `${name}: apps/backend imports @zukhruf/evlog`,
      ]);
    }),
);

void test.each(
  [
    {
      form: 'sets the variable to 0',
      baseLines: 'ENV NODE_NO_WARNINGS=0\n',
    },
    {
      form: 'has the lines of node-app',
      baseLines: `# logging.ts logs each warning as JSON; Node prints no line of its own.
ENV NODE_NO_WARNINGS=1
`,
    },
  ],
  ({ form, baseLines }) =>
    test(`a Dockerfile whose last stage starts from an earlier one that ${form} stays, and a next step names it`, async () => {
      const dockerfile = dockerfileOf638.replace(
        'FROM node:lts-alpine AS runtime\n',
        `FROM node:lts-alpine AS base\n${baseLines}\nFROM base AS runtime\n`,
      );
      const tree = backendOf638({
        dockerfile,
        logging: loggingTsBefore('backend'),
      });

      const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

      assert.equal(read(tree, 'apps/backend/Dockerfile'), dockerfile);
      assert.deepEqual(nextSteps, [
        `${name}: apps/backend imports @zukhruf/evlog`,
        alreadyNamedStep,
      ]);
    }),
);

test('a Dockerfile whose earlier stages only build and never name NODE_NO_WARNINGS gets the lines in its last stage', async () => {
  const tree = backendOf638({
    dockerfile: dockerfileOf638.replace(
      'FROM node:lts-alpine AS runtime\n',
      'FROM build AS assets\nRUN npx nx run @acme/web:build\n\nFROM node:lts-alpine AS runtime\n',
    ),
    logging: loggingTsBefore('backend'),
  });

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

  assert.match(
    read(tree, 'apps/backend/Dockerfile') ?? '',
    /AS runtime\n[\s\S]* BUILD_SHA=\$BUILD_SHA\n#.*\nENV NODE_NO_WARNINGS=1\nRUN npm install/,
  );
  assert.deepEqual(nextSteps, [`${name}: apps/backend imports @zukhruf/evlog`]);
});

void test.each(['MY_NODE_NO_WARNINGS', 'NODE_NO_WARNINGS_X'], (variable) =>
  test(`a Dockerfile that sets another variable, ${variable}, gets the lines`, async () => {
    const tree = backendOf638({
      dockerfile: dockerfileOf638.replace(
        ' BUILD_SHA=$BUILD_SHA\n',
        () => ` BUILD_SHA=$BUILD_SHA\nENV ${variable}=0\n`,
      ),
      logging: loggingTsBefore('backend'),
    });

    const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

    const migrated = read(tree, 'apps/backend/Dockerfile') ?? '';
    assert.match(
      migrated,
      / BUILD_SHA=\$BUILD_SHA\n#.*\nENV NODE_NO_WARNINGS=1\nENV /,
    );
    assert.ok(migrated.includes(`\nENV ${variable}=0\n`));
    assert.deepEqual(nextSteps, [
      `${name}: apps/backend imports @zukhruf/evlog`,
    ]);
  }),
);

test('a Dockerfile that has the ENV line of node-app only in an earlier stage stays, with a next step', async () => {
  const envLine =
    'ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 BUILD_SHA=$BUILD_SHA\n';
  const dockerfile = dockerfileOf638
    .replace(envLine, '')
    .replace('ENV NX_DAEMON=false\n', () => `ENV NX_DAEMON=false\n${envLine}`);
  const tree = backendOf638({
    dockerfile,
    logging: loggingTsBefore('backend'),
  });

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

  assert.equal(read(tree, 'apps/backend/Dockerfile'), dockerfile);
  assert.match(
    nextSteps[1] ?? '',
    /Dockerfile has not one whole ENV line of node-app in its last stage/,
  );
});

test('a backend with no serve target moves with NODE_NO_WARNINGS in its Dockerfile, and a next step names the variable that its package.json needs', async () => {
  const expected = await backendToday(backendAlone);
  // The migration of 0.8.841 then removes the log file.
  restoreLogFile(expected);
  const tree = backendOf638({
    dockerfile: dockerfileOf638,
    logging: loggingTsBefore('backend'),
  });
  updateJson(
    tree,
    'apps/backend/package.json',
    (manifest: ProjectManifest) => ({ ...manifest, nx: { targets: {} } }),
  );

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

  assert.equal(
    read(tree, 'apps/backend/src/logging.ts'),
    read(expected, 'apps/backend/src/logging.ts'),
  );
  assert.equal(serveOf(tree), undefined);
  assert.match(
    read(tree, 'apps/backend/Dockerfile') ?? '',
    / BUILD_SHA=\$BUILD_SHA\n#.*\nENV NODE_NO_WARNINGS=1\nRUN npm install/,
  );
  assert.deepEqual(nextSteps, [
    `${name}: apps/backend imports @zukhruf/evlog`,
    `${name}: apps/backend/package.json has no serve target; add "NODE_NO_WARNINGS": "1" to options.env of the target that runs src/server.ts by hand: the new logging.ts logs each Node warning as an event, and without the variable Node prints each one a second time`,
  ]);
});

test('a backend that node-app wrote before @zukhruf/evlog gets the files, the dependency and the env entry that node-app writes now', async () => {
  const withoutPull: Stack = async (workspace) =>
    restoreServeWithoutPull(workspace);
  const expected = await backendToday(withoutPull);
  const tree = await beforeEvlog(withoutPull);

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);
  // The migration of 0.8.680 then brings the crash record of server.ts, that
  // of 0.8.730 its node header, that of 0.8.759 the lines that the strict lint
  // allows, that of 0.8.817 the OpenTelemetry start, and that of 0.8.841 the
  // logs over OTLP.
  await exit1AfterACrash(tree);
  await serveBackendsOnNode(tree);
  await correctStrictLintFindings(tree);
  await startBackendsWithOpentelemetry(tree);
  await sendBackendLogsOverOtlp(tree);
  await serveBackendsInCompose(tree);
  await addLocalTelemetry(tree);

  const paths = [...sources, 'apps/backend/.env.example', 'apps/backend/.env'];
  assert.deepEqual(
    new Map(paths.map((path) => [path, read(tree, path)])),
    new Map(paths.map((path) => [path, read(expected, path)])),
  );
  assert.deepEqual(
    readJson(tree, 'apps/backend/package.json'),
    readJson(expected, 'apps/backend/package.json'),
  );
  assert.deepEqual(nextSteps, [`${name}: apps/backend imports @zukhruf/evlog`]);
});

test('the lines that pair, prisma and auth added stay, and the ui route of pair moves too', async () => {
  const expected = await backendToday(fullStack);
  const tree = await beforeEvlog(fullStack);

  await moveBackendsToZukhrufEvlog(tree);
  // The migration of 0.8.680 then brings the crash record of server.ts, that
  // of 0.8.730 its node header, that of 0.8.759 the lines that the strict lint
  // allows, that of 0.8.817 the OpenTelemetry start, and that of 0.8.841 the
  // logs over OTLP.
  await exit1AfterACrash(tree);
  await serveBackendsOnNode(tree);
  await correctStrictLintFindings(tree);
  await startBackendsWithOpentelemetry(tree);
  await sendBackendLogsOverOtlp(tree);
  await serveBackendsInCompose(tree);
  await addLocalTelemetry(tree);

  const paths = [...sources, uiRoutePath];
  assert.deepEqual(
    new Map(paths.map((path) => [path, read(tree, path)])),
    new Map(paths.map((path) => [path, read(expected, path)])),
  );
  assert.equal(
    readJson<Manifest>(tree, 'apps/backend/package.json').dependencies?.[
      '@zukhruf/evlog'
    ],
    readJson<Manifest>(expected, 'apps/backend/package.json').dependencies?.[
      '@zukhruf/evlog'
    ],
  );
  assert.match(
    read(tree, 'apps/backend/.env.example') ?? '',
    /^DEPLOYMENT_ENVIRONMENT=local$/m,
  );
});

test('a logging.ts that node-app wrote for Hono 4 moves too, whichever migration of 0.8.639 runs first', async () => {
  const expected = await backendToday(backendAlone);
  // The migration of 0.8.841 then removes the log file.
  restoreLogFile(expected);
  const tree = await beforeEvlog(backendAlone);
  tree.write(
    'apps/backend/src/logging.ts',
    loggingTsBefore('backend')
      .replace(answeringRouteImport, "import { routePath } from 'hono/route';")
      .replace(
        answeringRouteStep,
        `    // routePath() with the default index reads the handler that answered; an
    // explicit -1 would pick the last *matched* route (a catch-all).
    const matchedPath = routePath(context);
    if (matchedPath) {
      requestLogger?.set({ route: matchedPath });
    }
`,
      ),
  );

  await moveBackendsToZukhrufEvlog(tree);

  assert.equal(
    read(tree, 'apps/backend/src/logging.ts'),
    read(expected, 'apps/backend/src/logging.ts'),
  );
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

test('a backend that node-app wrote on @zukhruf/evlog stays, with no next step', async () => {
  const tree = await backendToday(fullStack);
  const before = changes(tree);

  const { nextSteps } = await moveBackendsToZukhrufEvlog(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});
