// The workspace of each old release in baselines/, after every later migration,
// is what the generators write now, except for the accepted rows (ADR 0017
// decision 6).
//
// baselines/<shape>-<release>.json holds what the generators of that release
// wrote, path to content. To make one:
//
// 1. `npm pack @zukhruf/nx@<release>` (0.8.854 or older: a later migration
//    has no version in the source, so src/testing/baseline.test.ts refuses a
//    newer baseline), and unpack it in a folder outside the
//    repo that has a node_modules link to the node_modules of this repo, so the
//    old generators run on this repo's Nx (24.1.1 for the five here). The dist
//    of each tarball equals the installed one: 0.8.142 of factory, 0.8.565 of
//    ladder, 0.8.674 of meddit, 0.8.757 of the git-hooks install of elt. No
//    checkout has 0.8.762: its tarball came from the npm cache.
// 2. Run a script with these three settings:
//    - the working directory packages/nx, because Prettier finds its plugins
//      from there;
//    - npm_config_offline=true, so Nx downloads no package;
//    - NX_WORKSPACE_ROOT_PATH=<an empty folder>, as the test target of this
//      project has. Without it the old node-app reads the project graph of this
//      repo, whose root has a lint target, and writes eslint.base.config.mjs.
// 3. The script makes the tree of generatorTree() (src/testing), calls
//    dist/generators/<name>/generator.js with the options of `shapes` below, in
//    that order, and writes each file that tree.listChanges() has and that is
//    not deleted, sorted by path, with JSON.stringify(files, null, 2). It gives
//    BETTER_AUTH_SECRET, which auth fills at random, the value stand-in.
import { join } from 'node:path';

import { type Tree, readJsonFile } from '@nx/devkit';
import { test } from '@testrig/parameterized';

import authGenerator from '../generators/auth/generator.ts';
import dokployGenerator from '../generators/dokploy/generator.ts';
import initGenerator from '../generators/init/generator.ts';
import libraryGenerator from '../generators/library/generator.ts';
import nodeAppGenerator from '../generators/node-app/generator.ts';
import npmReleaseGenerator from '../generators/npm-release/generator.ts';
import pairGenerator from '../generators/pair/generator.ts';
import prismaGenerator from '../generators/prisma/generator.ts';
import reactAppGenerator from '../generators/react-app/generator.ts';
import uiPackageGenerator from '../generators/ui-package/generator.ts';
import {
  type AcceptedDifference,
  assertOnlyAccepted,
  differences,
  fresh,
  migrated,
} from '../testing/baseline.ts';

const shapes = {
  app: async (tree: Tree) => {
    await nodeAppGenerator(tree, { directory: 'apps/backend' });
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
    await uiPackageGenerator(tree, {
      directory: 'packages/ui',
      importPath: '@acme/ui',
    });
    await dokployGenerator(tree, {
      api: 'apps/backend',
      owner: 'acme',
      name: 'acme',
    });
  },
  library: async (tree: Tree) => {
    await initGenerator(tree, {
      license: 'MIT',
      copyrightHolder: 'Acme',
      repository: 'acme/source',
    });
    await libraryGenerator(tree, {
      importPath: '@acme/signals',
      visibility: 'public',
      description: 'Signals.',
      directory: 'packages/signals',
    });
    await npmReleaseGenerator(tree);
  },
};

/** The migrated and the fresh value of each place of a file. */
type Places = Record<
  string,
  readonly [migrated: string | undefined, fresh: string | undefined]
>;

/** One accepted row for each place, all for the same reason. */
function because(
  why: string,
  files: Record<string, Places>,
): AcceptedDifference[] {
  return Object.entries(files).flatMap(([file, places]) =>
    Object.entries(places).map(
      ([place, [before, after]]): AcceptedDifference => ({
        kind: 'place',
        file,
        place,
        migrated: before,
        fresh: after,
        why,
      }),
    ),
  );
}

const jobId =
  'backlog #10381: 771eb72d7 gave the job its new id; the 0.8.738 migration says "Job names stay" and not why';

const workflowsInPreCommitComment = because(
  'backlog #10381: the 0.8.587 migration takes WorkflowChecks out and keeps the comment that names it (550e3a064)',
  {
    '.husky/pre-commit.ts': {
      'line "// without the lockfile, a package.json that breaks the lint, and a workflow"':
        ['a line', undefined],
      'line "// or action under .github that breaks the lint."': [
        'a line',
        undefined,
      ],
      'line "// without the lockfile, and a package.json that breaks the lint."':
        [undefined, 'a line'],
    },
  },
);

const fixTestComment = because(
  'backlog #11967: the migration remove-fix-test takes FixTest out and keeps the comment of the hook',
  {
    '.husky/commit-msg.ts': {
      'line "// changes what a published package ships needs a type that releases, a fix of"':
        ['a line', undefined],
      'line "// one needs its test, and a change of its public API names the items of its"':
        ['a line', undefined],
      'line "// consumers."': ['a line', undefined],
      'line "// changes what a published package ships needs a type that releases, and a"':
        [undefined, 'a line'],
      'line "// change of its public API names the items of its consumers."': [
        undefined,
        'a line',
      ],
    },
  },
);

const testOnARealServer =
  'backlog #10381: 27861a8b0 (the test of a node-app starts the real server) shipped no migration';

const productionStep =
  'backlog #11645 step 7: production moves onto compose.yml in each repo by hand, because the three repos edited infra/compose.dokploy.yml';

/** What dokploy wrote before production ran compose.yml. */
const productionFiles: AcceptedDifference[] = [
  {
    kind: 'file',
    file: 'infra/compose.dokploy.yml',
    onlyIn: 'migrated',
    why: productionStep,
  },
  ...because(productionStep, {
    'infra/src/environments/production/main.tf': {
      'line "# adopted production environment and the raw compose with its env, and, when"':
        ['a line', undefined],
      'line "# given, the Postgres password and the GHCR registry. It follows zukhruf\'s"':
        ['a line', undefined],
      'line "# main, as the actions of the workflows do."': [
        'a line',
        undefined,
      ],
      'line "# Each key of env reaches the backend through env_file: .env of the compose."':
        ['a line', undefined],
      'line "  compose_file = file(\\"${path.module}/../../../compose.dokploy.yml\\")"':
        ['a line', undefined],
      'line "    PUBLIC_HOST     = local.host"': ['a line', undefined],
      'line "    ALLOWED_ORIGINS = \\"https://${local.host}\\""': [
        'a line',
        undefined,
      ],
      'line "# adopted production environment and the compose.yml of the workspace with its"':
        [undefined, 'a line'],
      'line "# env, and, when given, the Postgres password and the GHCR registry. It follows"':
        [undefined, 'a line'],
      'line "# zukhruf\'s main, as the actions of the workflows do."': [
        undefined,
        'a line',
      ],
      'line "# env is the configuration of compose.yml in production: Dokploy writes it to"':
        [undefined, 'a line'],
      'line "# .env beside the file. The backend gets each key too, as its env file is .env."':
        [undefined, 'a line'],
      'line "  compose_file = file(\\"${path.module}/../../../../compose.yml\\")"':
        [undefined, 'a line'],
      'line "    COMPOSE_PROFILES         = \\"backend\\""': [
        undefined,
        'a line',
      ],
      'line "    BACKEND_IMAGE            = \\"ghcr.io/acme/acme-backend:latest\\""':
        [undefined, 'a line'],
      'line "    BACKEND_ENV_FILE         = \\".env\\""': [undefined, 'a line'],
      'line "    TRAEFIK_NETWORK          = \\"dokploy-network\\""': [
        undefined,
        'a line',
      ],
      'line "    TRAEFIK_NETWORK_EXTERNAL = \\"true\\""': [undefined, 'a line'],
      'line "    PUBLIC_HOST              = local.host"': [undefined, 'a line'],
      'line "    ALLOWED_ORIGINS          = \\"https://${local.host}\\""': [
        undefined,
        'a line',
      ],
    },
    'compose.yml': {
      'compose.services.backend-build-off.networks[0]': [
        undefined,
        '"default"',
      ],
      'compose.services.backend-build-off.networks[1]': [
        undefined,
        '"traefik"',
      ],
      'compose.services.backend-build-off.labels[0]': [
        undefined,
        '"traefik.enable=true"',
      ],
      'compose.services.backend-build-off.labels[1]': [
        undefined,
        '"traefik.docker.network=${TRAEFIK_NETWORK:-${COMPOSE_PROJECT_NAME}_traefik}"',
      ],
      'compose.services.backend-build-off.labels[2]': [
        undefined,
        '"traefik.http.routers.acme-web.rule=Host(`${PUBLIC_HOST:-}`)"',
      ],
      'compose.services.backend-build-off.labels[3]': [
        undefined,
        '"traefik.http.routers.acme-web.entrypoints=web"',
      ],
      'compose.services.backend-build-off.labels[4]': [
        undefined,
        '"traefik.http.routers.acme-web.middlewares=redirect-to-https@file"',
      ],
      'compose.services.backend-build-off.labels[5]': [
        undefined,
        '"traefik.http.routers.acme-web.service=acme"',
      ],
      'compose.services.backend-build-off.labels[6]': [
        undefined,
        '"traefik.http.routers.acme-websecure.rule=Host(`${PUBLIC_HOST:-}`)"',
      ],
      'compose.services.backend-build-off.labels[7]': [
        undefined,
        '"traefik.http.routers.acme-websecure.entrypoints=websecure"',
      ],
      'compose.services.backend-build-off.labels[8]': [
        undefined,
        '"traefik.http.routers.acme-websecure.tls.certresolver=letsencrypt"',
      ],
      'compose.services.backend-build-off.labels[9]': [
        undefined,
        '"traefik.http.routers.acme-websecure.service=acme"',
      ],
      'compose.services.backend-build-off.labels[10]': [
        undefined,
        '"traefik.http.services.acme.loadbalancer.server.port=3000"',
      ],
      'compose.networks.traefik.external': [
        undefined,
        '"${TRAEFIK_NETWORK_EXTERNAL:-false}"',
      ],
      'compose.networks.traefik.name': [
        undefined,
        '"${TRAEFIK_NETWORK:-${COMPOSE_PROJECT_NAME}_traefik}"',
      ],
    },
  }),
];

const clientOfItsOwn =
  'ADR 0047: the client is a generator of its own, so node-app and init do not name sdk-it. No migration takes a line from a repo';

const clientComments = because(clientOfItsOwn, {
  'apps/backend/src/app.ts': {
    'line "  // requestLogging() and the `output` helpers of @sdk-it/hono/runtime read"':
      ['a line', undefined],
    'line "  // the request through the context storage."': [
      'a line',
      undefined,
    ],
    'line "// Route modules register on the /api base path. Add new modules to this list;"':
      ['a line', undefined],
    'line "  // requestLogging() reads the request through the context storage."':
      [undefined, 'a line'],
    'line "// Route modules register on the /api base path. Add new modules to this list."':
      [undefined, 'a line'],
  },
});

/** The comment from 1374e37a9 on. */
const documentedRoutesComment = because(clientOfItsOwn, {
  'apps/backend/src/app.ts': {
    'line "// sdk-it documents each route that passes `validate` or `openapi` of"':
      ['a line', undefined],
    'line "// @sdk-it/hono/runtime."': ['a line', undefined],
  },
});

const clientIgnores = because(clientOfItsOwn, {
  '.gitignore': {
    'line "# Generated sdk-it clients: only the committed stubs stay"': [
      'a line',
      undefined,
    ],
    'line "**/.sdk-it/*"': ['a line', undefined],
    'line "!**/.sdk-it/package.json"': ['a line', undefined],
    'line "!**/.sdk-it/tsconfig.json"': ['a line', undefined],
  },
  '.prettierignore': { 'line ".sdk-it"': ['a line', undefined] },
});

/** The rows that the app baselines below 0.8.736 share. */
const olderApps: AcceptedDifference[] = [
  ...because(jobId, {
    '.github/workflows/check-and-test.yml': {
      'line "  ci:"': ['a line', undefined],
      'line "  check-and-test:"': [undefined, 'a line'],
    },
  }),
  ...because(
    'backlog #10381: 4c9b9e316 (no linter of Nx) shipped no migration; its text says that both changes have no effect',
    {
      'nx.json': {
        'generators.@nx/react.application.babel': ['true', undefined],
      },
      'apps/web/tsconfig.app.json': {
        'exclude[10]': ['"eslint.config.js"', '"vite.config.ts"'],
        'exclude[11]': ['"eslint.config.cjs"', '"vite.config.mts"'],
        'exclude[12]': ['"eslint.config.mjs"', '"vitest.config.ts"'],
        'exclude[13]': ['"vite.config.ts"', '"vitest.config.mts"'],
        'exclude[14]': ['"vite.config.mts"', undefined],
        'exclude[15]': ['"vitest.config.ts"', undefined],
        'exclude[16]': ['"vitest.config.mts"', undefined],
      },
    },
  ),
  {
    kind: 'file',
    file: 'apps/backend/src/testing/stack.ts',
    onlyIn: 'fresh',
    why: testOnARealServer,
  },
  ...because(testOnARealServer, {
    'apps/backend/package.json': {
      'devDependencies.@zukhruf/compose-stack': [undefined, 'a version'],
      'devDependencies.@zukhruf/docker': [undefined, 'a version'],
      'devDependencies.@zukhruf/docker-reaper': [undefined, 'a version'],
      'devDependencies.@zukhruf/fs': [undefined, 'a version'],
    },
    'apps/backend/tsconfig.app.json': {
      'exclude[1]': [undefined, '"src/testing/**"'],
    },
    'apps/backend/tsconfig.test.json': {
      'include[1]': [undefined, '"src/testing/**/*.ts"'],
    },
    'apps/backend/src/app.test.ts': {
      'line "import app from \'./app.ts\';"': ['a line', undefined],
      'line "test(\'answers the health check on the API base path, with no build sha outside an image\', async () => {"':
        ['a line', undefined],
      'line "  const response = await app.request(\'/api/healthz\');"': [
        'a line',
        undefined,
      ],
      'line "test(\'rejects unknown API routes with a JSON cause\', async () => {"':
        ['a line', undefined],
      'line "  const response = await app.request(\'/api/nope\');"': [
        'a line',
        undefined,
      ],
      'line "  assert.deepEqual(await response.json(), { status: \'ok\', sha: null });"':
        ['a line', undefined],
      'line "import { ComposeStackStartError, startServer } from \'./testing/stack.ts\';"':
        [undefined, 'a line'],
      'line "test(\'answers the health check on the API base path with the commit of the image\', async (t) => {"':
        [undefined, 'a line'],
      'line "  await using server = await startServer(t);"': [
        undefined,
        '3 lines',
      ],
      'line "  const response = await server.fetch(`${server.url}/api/healthz`);"':
        [undefined, 'a line'],
      "line \"  assert.deepEqual(await response.json(), { status: 'ok', sha: 'test' });\"":
        [undefined, 'a line'],
      'line "test(\'rejects unknown API routes with a JSON cause\', async (t) => {"':
        [undefined, 'a line'],
      'line "  const response = await server.fetch(`${server.url}/api/nope`);"':
        [undefined, 'a line'],
      'line "test(\'ends with exit code 143 when it is stopped\', async (t) => {"':
        [undefined, 'a line'],
      'line "  assert.equal(await server.stop(), 143);"': [undefined, 'a line'],
      'line "});"': [undefined, '2 lines'],
      'line "test(\'does not start with a variable that env.ts refuses\', async (t) => {"':
        [undefined, 'a line'],
      'line "  await assert.rejects("': [undefined, 'a line'],
      'line "    startServer(t, { variables: { DEPLOYMENT_ENVIRONMENT: \'laptop\' } }),"':
        [undefined, 'a line'],
      'line "    (error) => {"': [undefined, 'a line'],
      'line "      assert.ok(error instanceof ComposeStackStartError);"': [
        undefined,
        'a line',
      ],
      'line "      assert.partialDeepStrictEqual(error.services, ["': [
        undefined,
        'a line',
      ],
      "line \"        { name: 'backend', state: 'exited', exitCode: 1 },\"": [
        undefined,
        'a line',
      ],
      'line "      ]);"': [undefined, 'a line'],
      'line "      return true;"': [undefined, 'a line'],
      'line "    },"': [undefined, 'a line'],
      'line "  );"': [undefined, 'a line'],
    },
    'apps/backend/src/routes/auth.route.ts': {
      'line "// startup.ts at the first request, not at import: server.ts has loaded it"':
        ['a line', undefined],
      'line "// already, and a test that imports app.ts needs no database and no auth"':
        ['a line', undefined],
      'line "// environment."': ['a line', undefined],
      'line "// startup.ts at the first request, not at import, so app.ts itself needs no"':
        [undefined, 'a line'],
      'line "// database and no auth environment: server.ts has loaded startup.ts already."':
        [undefined, 'a line'],
    },
    'apps/backend/src/session.ts': {
      'line "// request, not at import, as routes/auth.route.ts does: a test that imports"':
        ['a line', undefined],
      'line "// app.ts needs no database and no auth environment."': [
        'a line',
        undefined,
      ],
      'line "// request, not at import, as routes/auth.route.ts does, so app.ts itself needs"':
        [undefined, 'a line'],
      'line "// no database and no auth environment."': [undefined, 'a line'],
    },
  }),
];

const sdkItSetup =
  'a known break, not an accepted difference: #7763. The 0.8.682 migration moves @sdk-it to 0.53.43 and sdk-it.config.ts keeps the form of 0.46, so the sdk target stops (d65e76dc2 shipped no migration)';

const app142: AcceptedDifference[] = [
  ...productionFiles,
  ...clientComments,
  ...olderApps,
  ...workflowsInPreCommitComment,
  ...because(
    'the next step of the 0.8.752 migration: it leaves a Dockerfile that is not the one node-app wrote last, and names the edits to make by hand',
    {
      'apps/backend/Dockerfile': {
        'line "FROM node:lts-alpine AS source"': ['a line', undefined],
        'line "ENV NX_DAEMON=false"': [
          '0 shared lines down',
          '4 shared lines down',
        ],
        'line "# sdk-it output out of the context; the committed .sdk-it/package.json stubs"':
          ['a line', undefined],
        'line "# stay in so `npm ci` links every client package."': [
          'a line',
          undefined,
        ],
        'line "RUN npm ci --ignore-scripts"': [
          '2 shared lines down',
          '0 shared lines down',
        ],
        'line "RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects @acme/backend,@acme/web \\\\"':
          ['a line', undefined],
        'line " && npx nx run @acme/backend:prune-lockfile"': [
          'a line',
          undefined,
        ],
        'line "RUN npm install -g npm@latest"': ['a line', undefined],
        'line "# prune-lockfile writes the runtime manifest (type: module, runtime deps only)"':
          ['a line', undefined],
        'line "# and a lockfile reduced to that closure."': [
          'a line',
          undefined,
        ],
        'line "COPY --from=build /workspace/apps/backend/dist/package.json /workspace/apps/backend/dist/package-lock.json ./"':
          ['a line', undefined],
        'line "RUN npm ci --omit=dev --ignore-scripts"': ['a line', undefined],
        'line "FROM base AS manifests"': [undefined, 'a line'],
        'line "# npm ci reads only the lockfile, the root manifest, its .npmrc and the"':
          [undefined, 'a line'],
        'line "# manifest of each workspace, so a change to any other file reuses the"':
          [undefined, 'a line'],
        'line "# installed layer. The manifests are the `workspaces` of package.json when"':
          [undefined, 'a line'],
        'line "# the generator ran: a new workspace needs its manifest here."':
          [undefined, 'a line'],
        'line "COPY package-lock.json package.json .npmrc ./"': [
          undefined,
          'a line',
        ],
        'line "COPY --parents apps/*/package.json packages/*/package.json tools/*/package.json apps/backend/.sdk-it/package.json ./"':
          [undefined, 'a line'],
        'line "FROM manifests AS dependencies"': [undefined, 'a line'],
        'line "# npm ci also installs an optional peer that the lockfile holds for a"':
          [undefined, 'a line'],
        'line "# devDependency (nx, vite, typescript), so no manifest names one here."':
          [undefined, 'a line'],
        'line "RUN npm pkg delete devDependencies --workspaces --include-workspace-root \\\\"':
          [undefined, 'a line'],
        'line " && npm ci --omit=dev --ignore-scripts --workspace @acme/backend"':
          [undefined, 'a line'],
        'line "FROM manifests AS source"': [undefined, 'a line'],
        'line "# sdk-it output out of the context."': [undefined, 'a line'],
        'line "RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects @acme/backend,@acme/web"':
          [undefined, 'a line'],
        'line "COPY --from=dependencies /workspace ./"': [undefined, 'a line'],
      },
      'apps/backend/package.json': {
        'nx.targets.prune-lockfile.dependsOn[0]': ['"build"', undefined],
        'nx.targets.prune-lockfile.cache': ['true', undefined],
        'nx.targets.prune-lockfile.executor': [
          '"@nx/js:prune-lockfile"',
          undefined,
        ],
        'nx.targets.prune-lockfile.outputs[0]': [
          '"{workspaceRoot}/apps/backend/dist/package.json"',
          undefined,
        ],
        'nx.targets.prune-lockfile.outputs[1]': [
          '"{workspaceRoot}/apps/backend/dist/package-lock.json"',
          undefined,
        ],
        'nx.targets.prune-lockfile.options.buildTarget': ['"build"', undefined],
      },
    },
  ),
  ...because(
    'the next step of the 0.8.853 migration: the 0.8.752 migration left this Dockerfile, so its stages are not the ones of node-app, and a person gives the stage watch the health check',
    {
      'apps/backend/Dockerfile': {
        'line "FROM node:lts-alpine AS runtime"': ['a line', undefined],
        'line "# No `${}` so /bin/sh never sees a substitution."': [
          '23 shared lines down',
          '0 shared lines down',
        ],
        'line "HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\\\"':
          ['23 shared lines down', '0 shared lines down'],
        'line "  CMD node -e \\"fetch(\'http://127.0.0.1:\' + process.env.PORT + \'/api/healthz\').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))\\""':
          ['23 shared lines down', '0 shared lines down'],
        'line "# The image and the stage of a laptop both start here, so both have the check."':
          [undefined, 'a line'],
        'line "FROM node:lts-alpine AS base"': [undefined, 'a line'],
        'line "FROM base AS runtime"': [undefined, 'a line'],
      },
    },
  ),
  ...because(
    'ded183ea0: each repo that has the line got a backlog item of its own (#7508 to #7512)',
    {
      'AGENTS.md': {
        'line "- In zsh, quote a task name in a variable (`\\"${p}:lint\\"`): `:l` and `:t` are modifiers."':
          ['a line', undefined],
      },
    },
  ),
  ...because(
    'ee22469ba: the owner chose a backlog item in each repo that has timing() (factory #8422, text2sql #8423)',
    {
      'apps/backend/src/app.ts': {
        'line "import { timing } from \'hono/timing\';"': ['a line', undefined],
        'line "  timing(),"': ['a line', undefined],
      },
    },
  ),
  {
    kind: 'file',
    file: 'apps/backend/openapi.ts',
    onlyIn: 'fresh',
    why: sdkItSetup,
  },
  ...because(sdkItSetup, {
    'package.json': {
      'devDependencies.@sdk-it/openapi': [undefined, 'a version'],
    },
    'apps/backend/tsconfig.scripts.json': {
      'include[0]': ['"sdk-it.config.ts"', '"openapi.ts"'],
      'include[1]': [undefined, '"sdk-it.config.ts"'],
    },
    'apps/backend/sdk-it.config.ts': {
      'line "// Project mode: the Hono routes reachable from tsconfig.app.json are analyzed"':
        ['a line', undefined],
      'line "// in memory and compiled into the ./.sdk-it workspace package"': [
        'a line',
        undefined,
      ],
      'line "// (`nx run @acme/backend:sdk`). The solution tsconfig.json lists no files,"':
        ['a line', undefined],
      'line "// so it must be the app config."': ['a line', undefined],
      'line "  tsconfig: \'./tsconfig.app.json\',"': ['a line', undefined],
      'line "  output: \'./.sdk-it\',"': ['a line', undefined],
      'line "import openapi from \'./openapi.ts\';"': [undefined, 'a line'],
      'line "// Project mode: the routes of openapi.ts are analyzed in memory and compiled"':
        [undefined, 'a line'],
      'line "// into the ./.sdk-it workspace package (`nx run @acme/backend:sdk`)."':
        [undefined, 'a line'],
      'line "  openapi,"': [undefined, 'a line'],
      'line "  name: \'backend\',"': [undefined, 'a line'],
    },
  }),
  ...because(
    'a known break, not an accepted difference: #7763. The client of @sdk-it 0.53.43 exports no Client, so the web app fails with TS2305 (f702753ae shipped no migration)',
    {
      'apps/web/src/api.ts': {
        'line "import { Client } from \'@acme/backend-client\';"': [
          'a line',
          undefined,
        ],
        'line "export const api = new Client({"': ['a line', undefined],
        'line "import { createBackend } from \'@acme/backend-client\';"': [
          undefined,
          'a line',
        ],
        'line "export const api = createBackend({"': [undefined, 'a line'],
      },
    },
  ),
  ...because(
    'backlog #10381: 0f114de5b stopped writing these overrides, which its text calls dead, and shipped no migration',
    {
      'package.json': {
        'overrides.@sdk-it/cli.typescript': ['"$typescript"', undefined],
        'overrides.@sdk-it/hono.typescript': ['"$typescript"', undefined],
      },
    },
  ),
  ...because(
    'backlog #10381: the 0.8.347 migration appends the documentation, which init writes before the entries of node-app, and d65e76dc2 added openapi.ts with no migration',
    {
      'nx.json': {
        'namedInputs.production[6]': [
          '"!{projectRoot}/sdk-it.config.{js,ts,mjs,mts}"',
          '"!{projectRoot}/README.md"',
        ],
        'namedInputs.production[7]': [
          '"!{projectRoot}/src/test-setup.[jt]s"',
          '"!{projectRoot}/CONTEXT.md"',
        ],
        'namedInputs.production[8]': [
          '"!{projectRoot}/README.md"',
          '"!{projectRoot}/CHANGELOG.md"',
        ],
        'namedInputs.production[9]': [
          '"!{projectRoot}/CONTEXT.md"',
          '"!{projectRoot}/docs/**"',
        ],
        'namedInputs.production[10]': [
          '"!{projectRoot}/CHANGELOG.md"',
          '"!{projectRoot}/sdk-it.config.{js,ts,mjs,mts}"',
        ],
        'namedInputs.production[11]': [
          '"!{projectRoot}/docs/**"',
          '"!{projectRoot}/openapi.ts"',
        ],
        'namedInputs.production[12]': [
          undefined,
          '"!{projectRoot}/src/test-setup.[jt]s"',
        ],
      },
    },
  ),
  ...because(
    'backlog #10381: the 0.8.342 migration adds .playwright-mcp/ without the heading that init writes above it (78dec53aa)',
    { '.gitignore': { 'line "# Agent tools"': [undefined, 'a line'] } },
  ),
  ...because(
    'backlog #10381: the 0.8.487 and 0.8.561 migrations add the steps of the hooks and keep the old comments (7d8ee3fe9, 5423c96a2)',
    {
      '.husky/commit-msg.ts': {
        'line "// .husky/commit-msg is a link to this file."': [
          'a line',
          undefined,
        ],
        'line "// .husky/commit-msg is a link to this file. Each push can release, so the"':
          [undefined, 'a line'],
        'line "// message must give nx release its scope and no breaking change, which would"':
          [undefined, 'a line'],
        'line "// make a major version; it ends with no attribution trailer. A commit that"':
          [undefined, 'a line'],
        'line "// changes what a published package ships needs a type that releases, and a"':
          [undefined, 'a line'],
        'line "// change of its public API names the items of its consumers."':
          [undefined, 'a line'],
      },
      '.husky/pre-push.ts': {
        'line "// shell that sets another value builds the same."': [
          'a line',
          undefined,
        ],
        'line "// shell that sets another value builds the same. api-report refuses a public"':
          [undefined, 'a line'],
        'line "// API that its committed API Extractor report does not match. NewestRelease"':
          [undefined, 'a line'],
        'line "// moves the @zukhruf and @testrig packages to their newest release, with the"':
          [undefined, 'a line'],
        'line "// migrations of @zukhruf/nx, in a commit of its own before Build proves it."':
          [undefined, 'a line'],
      },
    },
  ),
  ...because(
    'backlog #10381: the 0.8.375 migration takes the tag test:docker out and leaves an empty list, which the generators no longer write (492d6f374)',
    {
      'apps/backend/package.json': { 'nx.tags': ['[]', undefined] },
      'packages/db/package.json': { 'nx.tags': ['[]', undefined] },
    },
  ),
  ...because(
    'backlog #10381: 1374e37a9 changed the comment and shipped no migration',
    {
      'apps/backend/src/app.ts': {
        'line "// sdk-it only discovers routes that use `validate` and a JSDoc @openapi tag."':
          ['a line', undefined],
      },
    },
  ),
  ...because(
    'backlog #10381: 3ed603435 changed the comment and shipped no migration',
    {
      'apps/backend/src/routes/healthz.route.ts': {
        'line "// sdk-it discovers a route only when: the path is a string literal, an"':
          ['a line', undefined],
        'line "// argument is a call literally named `validate` whose selector is an arrow"':
          ['a line', undefined],
        'line "// function, the last argument is an arrow function, and the JSDoc block sits"':
          ['a line', undefined],
        'line "// directly above the statement."': ['a line', undefined],
        'line "// sdk-it documents this route from the JSDoc block directly above the"':
          [undefined, 'a line'],
        'line "// statement."': [undefined, 'a line'],
      },
    },
  ),
  ...because(
    'backlog #10381: 4345ee820 (the test limit has one home, test.json) shipped no migration',
    {
      'apps/web/vite.config.ts': {
        'line "      // 300 s is zukhruf\'s test limit (zukhruf/no-short-test-timeout)."':
          ['a line', undefined],
        'line "      testTimeout: 300_000,"': ['a line', undefined],
        'line "      // The test limit of zukhruf, the default of @zukhruf/nx/test."':
          [undefined, 'a line'],
        'line "      testTimeout: 300000,"': [undefined, 'a line'],
      },
    },
  ),
  ...because(
    'backlog #10381: bddea3f86 (the tests of a db package clone one migrated template) shipped no migration',
    {
      'packages/db/package.json': {
        'devDependencies.@zukhruf/testing': [undefined, 'a version'],
      },
      'apps/backend/src/database.test.ts': {
        'line "import { Postgres } from \'@zukhruf/testing/postgres\';"': [
          'a line',
          undefined,
        ],
        'line "import { applySchema } from \'@acme/db/testing\';"': [
          'a line',
          undefined,
        ],
        'line "const postgres = new Postgres({ environment: process.env });"': [
          'a line',
          undefined,
        ],
        'line "  await using database = await postgres.database();"': [
          'a line',
          undefined,
        ],
        'line "  await applySchema(database.connectionString);"': [
          'a line',
          undefined,
        ],
        'line "import { migrated } from \'@acme/db/testing\';"': [
          undefined,
          'a line',
        ],
        'line "  await using database = await migrated.database();"': [
          undefined,
          'a line',
        ],
      },
      'packages/db/src/index.test.ts': {
        'line "import { Postgres } from \'@zukhruf/testing/postgres\';"': [
          'a line',
          undefined,
        ],
        'line "import { applySchema } from \'./testing.ts\';"': [
          'a line',
          undefined,
        ],
        'line "const postgres = new Postgres({ environment: process.env });"': [
          'a line',
          undefined,
        ],
        'line "  await using database = await postgres.database();"': [
          'a line',
          undefined,
        ],
        'line "  await applySchema(database.connectionString);"': [
          'a line',
          undefined,
        ],
        'line "import { migrated } from \'./testing.ts\';"': [
          undefined,
          'a line',
        ],
        'line "  await using database = await migrated.database();"': [
          undefined,
          'a line',
        ],
      },
      'packages/db/src/testing.ts': {
        'line "import { readFile, readdir } from \'node:fs/promises\';"': [
          'a line',
          undefined,
        ],
        'line "export async function applySchema(connectionString: string): Promise<void> {"':
          ['a line', undefined],
        'line "  const migrations = (await readdir(migrationsDir, { withFileTypes: true }))"':
          ['a line', undefined],
        'line "    .filter((entry) => entry.isDirectory())"': [
          'a line',
          undefined,
        ],
        'line "    .map((entry) => entry.name)"': ['a line', undefined],
        'line "    .toSorted();"': ['a line', undefined],
        'line "    for (const migration of migrations) {"': [
          'a line',
          undefined,
        ],
        'line "      await client.query("': ['a line', undefined],
        "line \"        await readFile(join(migrationsDir, migration, 'migration.sql'), 'utf8'),\"":
          ['a line', undefined],
        'line "      );"': ['a line', undefined],
        'line "    }"': ['a line', undefined],
        'line "import { hash } from \'node:crypto\';"': [undefined, 'a line'],
        'line "import { glob, readFile } from \'node:fs/promises\';"': [
          undefined,
          'a line',
        ],
        'line "import { Postgres } from \'@zukhruf/testing/postgres\';"': [
          undefined,
          'a line',
        ],
        'line "// Read once, so the template\'s key and its build see the same files."':
          [undefined, 'a line'],
        'line "const migrations = await Promise.all("': [undefined, 'a line'],
        'line "  (await Array.fromAsync(glob(\'*/migration.sql\', { cwd: migrationsDir })))"':
          [undefined, 'a line'],
        'line "    .toSorted()"': [undefined, 'a line'],
        'line "    .map(async (file) => ({"': [undefined, 'a line'],
        'line "      file,"': [undefined, 'a line'],
        'line "      sql: await readFile(join(migrationsDir, file), \'utf8\'),"':
          [undefined, 'a line'],
        'line "    })),"': [undefined, 'a line'],
        'line ");"': [undefined, 'a line'],
        'line "async function applySchema(connectionString: string): Promise<void> {"':
          [undefined, 'a line'],
        'line "    for (const { sql } of migrations) await client.query(sql);"':
          [undefined, 'a line'],
        'line "/**"': [undefined, 'a line'],
        'line " * The schema of the committed migrations as a template of the shared test"':
          [undefined, 'a line'],
        'line " * server: the first `migrated.database()` on a server builds it with"':
          [undefined, 'a line'],
        'line " * applySchema, and each call gives a clone. The migrations then run once for"':
          [undefined, 'a line'],
        'line " * each server, so no two test databases run their role statements, which are"':
          [undefined, 'a line'],
        'line " * cluster-wide, at the same time. The key is a hash of the names and contents"':
          [undefined, 'a line'],
        'line " * of the migration files, so a new or changed migration builds a new template."':
          [undefined, 'a line'],
        'line " */"': [undefined, 'a line'],
        'line "export const migrated = new Postgres({ environment: process.env }).template({"':
          [undefined, 'a line'],
        'line "  key: hash(\'sha256\', JSON.stringify(migrations)),"': [
          undefined,
          'a line',
        ],
        'line "  build: (database) => applySchema(database.connectionString),"':
          [undefined, 'a line'],
        'line "});"': [undefined, 'a line'],
      },
    },
  ),
];

const app674: AcceptedDifference[] = [
  ...productionFiles,
  ...clientComments,
  ...documentedRoutesComment,
  ...olderApps,
  ...fixTestComment,
  ...because(
    'backlog #9850: no migration for an existing app, because what it has works; the 0.8.639 migration writes it only for an app below that release (#10171)',
    {
      'apps/backend/src/logging.ts': {
        'line "    // evlog gives it to an error tracker as the release."': [
          undefined,
          'a line',
        ],
        'line "    version: process.env.BUILD_SHA,"': [undefined, 'a line'],
      },
    },
  ),
];

const app762: AcceptedDifference[] = [
  ...productionFiles,
  ...clientComments,
  ...documentedRoutesComment,
  ...fixTestComment,
  ...because(
    'the 0.8.842 migration keeps the line, because log files of the FileSink up to 0.8.840 can still be on the disk',
    {
      '.dockerignore': { 'line "**/.evlog"': ['a line', undefined] },
    },
  ),
];

const library565: AcceptedDifference[] = [
  ...clientIgnores,
  ...fixTestComment,
  ...workflowsInPreCommitComment,
  ...because(jobId, {
    '.github/workflows/check-and-test.yml': {
      'line "  ci:"': ['a line', undefined],
      'line "  check-and-test:"': [undefined, 'a line'],
    },
  }),
];

const baselines: {
  shape: keyof typeof shapes;
  release: string;
  accepted: AcceptedDifference[];
}[] = [
  { shape: 'app', release: '0.8.142', accepted: app142 },
  { shape: 'app', release: '0.8.674', accepted: app674 },
  { shape: 'app', release: '0.8.762', accepted: app762 },
  { shape: 'library', release: '0.8.565', accepted: library565 },
  {
    shape: 'library',
    release: '0.8.757',
    accepted: [...clientIgnores, ...fixTestComment],
  },
];

void test.each(baselines, ({ shape, release, accepted }) =>
  test(`the migrations bring the ${shape} workspace of ${release} to a fresh one, except for its accepted rows`, async () => {
    const files = new Map(
      Object.entries(
        readJsonFile<Record<string, string>>(
          join(import.meta.dirname, 'baselines', `${shape}-${release}.json`),
        ),
      ),
    );

    const after = await migrated({ release, files });

    const now = await fresh(shapes[shape]);
    assertOnlyAccepted(release, await differences(after, now), accepted);
  }),
);
