import assert from 'node:assert/strict';

import { type Tree, readJson, updateJson } from '@nx/devkit';
import { parse, parseDocument } from 'yaml';

import { test } from '@zukhruf/parameterized-test';

import authGenerator from '../../generators/auth/generator.ts';
import libraryGenerator from '../../generators/library/generator.ts';
import type { Bundler } from '../../generators/node-app/server-build/server-builds.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import uiPackageGenerator from '../../generators/ui-package/generator.ts';
import {
  type Stack,
  backendAlone,
  backendToday,
} from '../../testing/backend-today.ts';
import { readManifest } from '../../testing/generated-json.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import { restorePortlessByScope } from '../../testing/restore-portless-by-scope.ts';
import { restoreServeWithoutPull } from '../../testing/restore-serve-without-pull.ts';
import nameWebByStack from './name-web-by-stack.ts';

const root = 'apps/backend';
const old = 'https://web.acme.localhost';
const origin = 'https://web.${COMPOSE_PROJECT_NAME}.localhost';
/** The folder of the virtual Tree is /virtual. */
const address = 'https://web.virtual.localhost';

const step = (text: string) => `name-web-by-stack: ${text}`;

const inStack = (app: string) =>
  `npx nx run @acme/${app}:portless now starts apps/${app} in the stack, and portless names it by the stack, which is the folder of the clone. `;

const movedText = (app: string) =>
  `${inStack(app)}Its address was https://${app}.acme.localhost and is https://${app}.virtual.localhost: change what names the old one, such as a bookmark or the redirect URL of a sign-in provider`;

const movedStep = (web = 'web') => step(movedText(web));

const backendGone = `the portless target of ${root}, which served https://backend.acme.localhost, is gone`;

/** The step of a backend that lost its target to the one of `web`. */
const servedStep = (
  web = 'web',
  host = 'virtual',
  runs = 'npx nx run @acme/backend:serve',
) =>
  step(
    `${backendGone}. While ${runs} runs, npx nx run @acme/${web}:portless names the backend too, at https://backend.${host}.localhost`,
  );

/** The step of a backend whose web app has no target in the stack. */
const portKeptStep = step(
  `${backendGone}, because it would move the port that /api of apps/web goes to. Run npx nx run @acme/backend:serve`,
);

const goneText = (web: string, at = ' at http://localhost:5173') =>
  `the portless target of apps/${web}, which served https://${web}.acme.localhost, is gone. Open the web app with npx nx run @acme/${web}:dev${at}`;

const backendMovedStep = step(
  `${movedText('backend')}. While npx nx run @acme/backend:portless runs, the app answers there and not on BACKEND_PORT`,
);

const clonesStep = (edits = '') =>
  step(
    `the .env files are not in Git, so each other clone keeps its own. ${edits}A COMPOSE_PROJECT_NAME in the root .env of a clone names its stack, and so its address`,
  );

const originInClones = `In each one, write ${origin} in place of ${old} in ALLOWED_ORIGINS of ${root}/.env. `;

const proxySettings = {
  options: { env: { PORTLESS_UNPRIVILEGED: '1', PORTLESS_HTTPS: '1' } },
};

const paired: Stack = async (tree) => {
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: root, web: 'apps/web' });
};

const signedIn: Stack = async (tree) => {
  await paired(tree);
  await prismaGenerator(tree, { directory: 'packages/db', backend: root });
  await authGenerator(tree, {
    backend: root,
    db: 'packages/db',
    web: 'apps/web',
  });
};

const withPackages: Stack = async (tree) => {
  await signedIn(tree);
  await libraryGenerator(tree, {
    importPath: '@acme/signals',
    visibility: 'private',
    description: 'Signals.',
  });
  await uiPackageGenerator(tree, {
    directory: 'packages/ui',
    importPath: '@acme/ui',
  });
};

/** What the vite.config.ts of 0.8.857 had for a dev server that portless starts, in place of the text of today. */
const underPortless = [
  [
    /(?<=VITEST === 'true';\n)/,
    `  // Set by portless only when it launches the dev server; unlike PORT it
  // cannot be set by a stray shell env.
  const underPortless = Boolean(process.env.PORTLESS_URL);
`,
  ],
  [
    '      port: 5173,\n',
    `      port:
        underPortless && (process.env.PORT ?? '') !== ''
          ? Number(process.env.PORT)
          : 5173,
      // portless dials 127.0.0.1; 'localhost' binds ::1-only on macOS (IPv6
      // first) so the proxy can't reach it. Bind IPv4 explicitly under
      // portless.
      host: underPortless ? '127.0.0.1' : 'localhost',
`,
  ],
  [
    /^ {6}\/\/ Forward browser(?:.*\n)*?(?= {6}forwardConsole)/m,
    `      ws: underPortless ? { clientPort: 443, protocol: 'wss' } : undefined,
      // Forward browser console output and uncaught errors over the HMR socket
      // into this process's stdout, so a transcript of the dev server (see the
      // portless target) is enough to read what the page logged. Vite's default
      // only turns this on when it detects an agent in the environment.
`,
  ],
] as const;

/** Brings the web app that react-app wrote today back to the one of 0.8.857. */
function restoreWeb(tree: Tree, web: string): void {
  restorePortlessByScope(tree, { root: `apps/${web}` });
  const config = `apps/${web}/vite.config.ts`;
  tree.write(
    config,
    underPortless.reduce(
      (text, [today, before]) => text.replace(today, () => before),
      generatedFile(tree, config)
        .replace(
          '{ defaultClientConditions, defineConfig }',
          '{ defineConfig }',
        )
        .replace(/ {4}resolve: \{\n.*\n.*\n {4}\},\n/, ''),
    ),
  );
}

/** The workspace of `backendToday` with its apps as 0.8.857 wrote them. */
async function before(
  stack: Stack = signedIn,
  bundler: Bundler = 'esbuild',
  webs = ['web'],
): Promise<Tree> {
  const tree = await backendToday(stack, bundler);
  restorePortlessByScope(tree, { root, port: 3000 });
  const compose = parseDocument(generatedFile(tree, 'compose.yml'));
  for (const web of webs) {
    compose.deleteIn(['services', web]);
    restoreWeb(tree, web);
  }
  compose.deleteIn(['services', 'telemetry-mcp', 'labels']);
  tree.write('compose.yml', compose.toString({ lineWidth: 0 }));
  for (const file of ['.env.example', '.env']) {
    const path = `${root}/${file}`;
    tree.write(path, generatedFile(tree, path).replace(origin, old));
  }
  if (bundler === 'none')
    replaceIn(tree, 'Dockerfile', [
      ['FROM manifests AS source\n', 'FROM manifests AS build\n'],
      ['\nFROM source AS build\n', ''],
    ]);
  return tree;
}

/** The files, with the services of compose.yml in no order and without the random secret of auth. */
function workspace(tree: Tree): Map<string, unknown> {
  const files = new Map<string, unknown>(fileContents(tree));
  files.set('compose.yml', parse(generatedFile(tree, 'compose.yml')));
  const env = `${root}/.env`;
  files.set(
    env,
    generatedFile(tree, env).replace(/^BETTER_AUTH_SECRET=.*$/m, ''),
  );
  return files;
}

/** The files that differ from `untouched`. */
const changed = (
  tree: Tree,
  untouched: ReadonlyMap<string, string | undefined>,
): string[] =>
  [...fileContents(tree)]
    .filter(([path, content]) => untouched.get(path) !== content)
    .map(([path]) => path)
    .toSorted();

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`a workspace of 0.8.857 with --bundler=${bundler} ends as a fresh one, and a second run changes nothing`, async () => {
    const tree = await before(withPackages, bundler);

    const first = await nameWebByStack(tree);
    const migrated = fileContents(tree);
    const second = await nameWebByStack(tree);

    assert.deepEqual(
      workspace(tree),
      workspace(await backendToday(withPackages, bundler)),
    );
    assert.deepEqual(first.nextSteps, [
      movedStep(),
      servedStep(),
      clonesStep(originInClones),
    ]);
    assert.deepEqual(second, { nextSteps: [] });
    assert.deepEqual(fileContents(tree), migrated);
  }),
);

test('each package that is there gets its mount line, but the db package', async () => {
  const tree = await before(withPackages);

  await nameWebByStack(tree);

  assert.match(
    generatedFile(tree, 'compose.yml'),
    /volumes:\n {6}- \.\/apps\/web:\/workspace\/apps\/web\n {6}- \.\/packages\/signals\/src:\/workspace\/packages\/signals\/src\n {6}- \.\/packages\/ui\/src:\/workspace\/packages\/ui\/src\n {4}healthcheck:/,
  );
});

test('two web apps with one backend each get their service and their target', async () => {
  const both: Stack = async (tree) => {
    await signedIn(tree);
    await reactAppGenerator(tree, { directory: 'apps/admin' });
    await pairGenerator(tree, { api: root, web: 'apps/admin' });
  };
  const tree = await before(both, 'esbuild', ['web', 'admin']);

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(workspace(tree), workspace(await backendToday(both)));
  assert.deepEqual(nextSteps, [
    movedStep('admin'),
    movedStep(),
    servedStep('admin'),
    clonesStep(originInClones),
  ]);
});

test('a paired web app with no sign-in moves, and no origin is added', async () => {
  const tree = await before(paired);
  const untouched = fileContents(tree);

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(changed(tree, untouched), [
    'apps/backend/package.json',
    'apps/web/package.json',
    'apps/web/vite.config.ts',
    'compose.yml',
  ]);
  assert.deepEqual(nextSteps, [movedStep(), servedStep(), clonesStep()]);
});

test('a web app with no backend loses its portless target, and its Vite reads a library', async () => {
  const alone: Stack = async (tree) => {
    await reactAppGenerator(tree, { directory: 'apps/web' });
  };
  const tree = await before(alone);

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(workspace(tree), workspace(await backendToday(alone)));
  assert.deepEqual(nextSteps, [
    step(
      `${goneText('web')}, or pair it with a backend: npx nx g @zukhruf/nx:pair --api <backend> --web apps/web writes a target that names it by the stack`,
    ),
    backendMovedStep,
    clonesStep(),
  ]);
});

void test.each(
  [
    { of: 'a backend alone', stack: backendAlone },
    {
      of: 'a backend with a database',
      stack: async (tree: Tree) => {
        await prismaGenerator(tree, {
          directory: 'packages/db',
          backend: root,
        });
      },
    },
  ],
  ({ of, stack }) =>
    test(`${of} gets the target that names it by the stack, and a second run changes nothing`, async () => {
      const tree = await before(stack, 'esbuild', []);

      const first = await nameWebByStack(tree);
      const migrated = fileContents(tree);
      const second = await nameWebByStack(tree);

      assert.deepEqual(workspace(tree), workspace(await backendToday(stack)));
      assert.deepEqual(first.nextSteps, [backendMovedStep, clonesStep()]);
      assert.deepEqual(second, { nextSteps: [] });
      assert.deepEqual(fileContents(tree), migrated);
    }),
);

test('a backend that compose.yml does not serve loses its target, with the generator to run', async () => {
  const tree = await before(backendAlone, 'esbuild', []);
  tree.write('compose.yml', 'services: {}\n');

  const { nextSteps } = await nameWebByStack(tree);

  assert.ok(!generatedFile(tree, `${root}/package.json`).includes('portless'));
  assert.deepEqual(nextSteps, [
    step(
      'the portless target of apps/backend, which served https://backend.acme.localhost, is gone, because compose.yml has no service that builds it. Run npx nx g @zukhruf/nx:node-app apps/backend, which writes the service and a target that names the backend by the stack',
    ),
  ]);
});

test('a portless target of the backend that a person changed stays, with one next step', async () => {
  const tree = await before(backendAlone, 'esbuild', []);
  restoreServeWithoutPull(tree);
  replaceIn(tree, 'package.json', [['--name backend.acme', '--name api']]);
  const untouched = fileContents(tree);

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(changed(tree, untouched), []);
  assert.deepEqual(nextSteps, [
    step(
      'the portless target of apps/backend is not the one that the generators wrote, so it stays. A new backend gets {"command":"portless compose up --build --watch backend"}',
    ),
  ]);
});

test('the old origin of the backend moves with the one of the web app', async () => {
  const tree = await before();
  const path = `${root}/.env`;
  replaceText(
    tree,
    path,
    `localhost:5173,${old}\n`,
    `localhost:5173,${old},https://backend.acme.localhost\n`,
  );

  const { nextSteps } = await nameWebByStack(tree);

  assert.ok(
    generatedFile(tree, path).includes(
      `localhost:5173,${origin},https://backend.\${COMPOSE_PROJECT_NAME}.localhost\n`,
    ),
  );
  assert.deepEqual(nextSteps, [
    movedStep(),
    servedStep(),
    clonesStep(
      `In each one, write ${origin} in place of ${old} in ALLOWED_ORIGINS of ${root}/.env, and write https://backend.\${COMPOSE_PROJECT_NAME}.localhost in place of https://backend.acme.localhost in ALLOWED_ORIGINS of ${root}/.env. `,
    ),
  ]);
});

test('a workspace with no app stays, with no step', async () => {
  const tree = generatorTree();
  await libraryGenerator(tree, {
    importPath: '@acme/signals',
    visibility: 'private',
    description: 'Signals.',
  });
  const untouched = fileContents(tree);

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(nextSteps, []);
  assert.deepEqual(fileContents(tree), untouched);
});

void test.each(
  [
    {
      change: 'command',
      portless: { command: 'portless --name mine -- npm start' },
    },
    {
      change: 'dependsOn',
      portless: {
        command:
          'portless --name web.acme -- nx run @acme/web:dev --output-style=stream-without-prefixes',
        dependsOn: ['seed'],
      },
    },
  ],
  ({ change, portless }) =>
    test(`a portless target with a ${change} of a person stays with one next step, and so do its origin and its lines in vite.config.ts, and the target of the backend goes`, async () => {
      const tree = await before();
      updateJson(
        tree,
        'apps/web/package.json',
        (manifest: { nx: { targets: object } }) => {
          Object.assign(manifest.nx.targets, { portless });
          return manifest;
        },
      );
      const untouched = fileContents(tree);

      const { nextSteps } = await nameWebByStack(tree);

      assert.deepEqual(changed(tree, untouched), [
        'apps/backend/package.json',
        'apps/web/vite.config.ts',
        'compose.yml',
      ]);
      assert.deepEqual(nextSteps, [
        step(
          `the portless target of apps/web is not the one that the generators wrote, so it stays. To open the web app at ${address}, give it {"command":"portless compose up --build --watch web","syncGenerators":["@juristr/nx-tailwind-sync:source-directives"]}, and add that address to ALLOWED_ORIGINS of apps/backend`,
        ),
        portKeptStep,
      ]);
      assert.match(
        generatedFile(tree, 'apps/web/vite.config.ts'),
        /PORTLESS_URL/,
      );
    }),
);

test('a backend that serves on this machine keeps its origins, with the next step of auth', async () => {
  const tree = await before();
  serveAs(tree, { command: 'node src/server.ts' });
  const envs = ['.env.example', '.env'].map((file) => `${root}/${file}`);
  const untouched = envs.map((path) => generatedFile(tree, path));

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(
    envs.map((path) => generatedFile(tree, path)),
    untouched,
  );
  assert.deepEqual(nextSteps, [
    movedStep(),
    step(
      'serve of apps/backend runs on this machine, and the service web sends /api to the service backend, so /api answers only while that one runs. Give serve the command "docker compose up --build --watch backend"',
    ),
    step(
      `serve of apps/backend runs on this machine, where nothing fills in \${COMPOSE_PROJECT_NAME}, so ALLOWED_ORIGINS gets no origin of portless. Add ${address} to it in apps/backend/.env.`,
    ),
    servedStep('web', 'virtual', 'the service backend'),
    clonesStep(),
  ]);
});

void test.each(
  [
    {
      of: 'double quotes, spaces and a comment',
      value: `"https://a.example, ${old}" # ours`,
      moved: `"https://a.example, ${origin}" # ours`,
      byHand: undefined,
    },
    {
      of: 'single quotes',
      value: `'http://localhost:5173,${old}'`,
      moved: `'http://localhost:5173,${old}'`,
      byHand: `is in single quotes, in which Compose fills in no variable, so it stays. By hand: write it in double quotes, with ${origin} in place of ${old}`,
    },
    {
      of: 'the port of a proxy',
      value: `http://localhost:5173,${old}:8443`,
      moved: `http://localhost:5173,${old}:8443`,
      byHand: `names ${old}:8443, which auth did not write, so that stays. By hand: add ${origin}, with the port of your portless proxy when it is not 443`,
    },
    {
      of: 'the old origin and one with the port of a proxy',
      value: `${old},${old}:8443`,
      moved: `${origin},${old}:8443`,
      byHand: `names ${old}:8443, which auth did not write, so that stays. By hand: add ${origin}, with the port of your portless proxy when it is not 443`,
    },
    {
      of: 'a portless name of a person',
      value: 'https://mine.localhost',
      moved: 'https://mine.localhost',
      byHand: `names https://mine.localhost, which auth did not write, so that stays. By hand: add ${origin}, with the port of your portless proxy when it is not 443`,
    },
    {
      of: 'the new origin with the port of a proxy',
      value: `${origin}:8443`,
      moved: `${origin}:8443`,
      byHand: undefined,
    },
  ],
  ({ of, value, moved, byHand }) =>
    test(`an ALLOWED_ORIGINS with ${of} ${byHand === undefined ? 'needs no step' : 'gets one next step'}`, async () => {
      const tree = await before();
      const path = `${root}/.env`;
      const line = `ALLOWED_ORIGINS=http://localhost:5173,${old}\n`;
      replaceText(tree, path, line, `ALLOWED_ORIGINS=${value}\n`);
      const text = generatedFile(tree, path);

      const { nextSteps } = await nameWebByStack(tree);

      assert.equal(
        generatedFile(tree, path),
        text.replace(value, () => moved),
      );
      assert.deepEqual(nextSteps, [
        movedStep(),
        ...(byHand === undefined
          ? []
          : [step(`ALLOWED_ORIGINS of ${path} ${byHand}`)]),
        servedStep(),
        clonesStep(originInClones),
      ]);
    }),
);

test('a stack with the name of the scope keeps the address, and the step says so', async () => {
  const tree = await before();
  replaceText(tree, 'compose.yml', 'services:\n', 'name: acme\nservices:\n');

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(nextSteps, [
    step(`${inStack('web')}Its address stays ${old}`),
    servedStep('web', 'acme'),
    clonesStep(originInClones),
  ]);
});

test('a backend with no .env gets the new origin in .env.example, and no .env', async () => {
  const tree = await before();
  tree.delete(`${root}/.env`);

  await nameWebByStack(tree);

  assert.ok(!tree.exists(`${root}/.env`));
  assert.match(
    generatedFile(tree, `${root}/.env.example`),
    new RegExp(
      `^${RegExp.escape(`ALLOWED_ORIGINS=http://localhost:5173,${origin}`)}$`,
      'm',
    ),
  );
});

void test.each(
  [
    {
      place: 'compose.yml',
      name: (tree: Tree) => {
        replaceText(
          tree,
          'compose.yml',
          'services:\n',
          'name: my_shop\nservices:\n',
        );
      },
      fix: '"name: my-shop" in compose.yml',
    },
    {
      place: 'the root .env',
      name: (tree: Tree) => {
        tree.write(
          '.env',
          `${generatedFile(tree, '.env')}COMPOSE_PROJECT_NAME=my_shop\n`,
        );
      },
      fix: 'COMPOSE_PROJECT_NAME=my-shop in .env',
    },
  ],
  ({ place, name, fix }) =>
    test(`a stack whose name in ${place} is no host name gets the hint of auth`, async () => {
      const tree = await before();
      name(tree);

      const { nextSteps } = await nameWebByStack(tree);

      assert.deepEqual(nextSteps, [
        movedStep().replace(address, 'https://web.my-shop.localhost'),
        step(
          `The stack has the name my_shop, which is no host name: portless serves apps/web at https://web.my-shop.localhost, and sign-in answers 403 there. Write ${fix}.`,
        ),
        servedStep('web', 'my-shop'),
        clonesStep(originInClones),
      ]);
    }),
);

void test.each(
  [
    { of: 'a key of its own', to: 'root: import.meta.dirname, resolve: {},' },
    { of: 'another cacheDir', to: 'root: import.meta.dirname,' },
  ],
  ({ of, to }) =>
    test(`a vite.config.ts with ${of} gets no condition but one next step, and loses its lines for portless`, async () => {
      const tree = await before();
      const path = 'apps/web/vite.config.ts';
      replaceText(tree, path, 'root: import.meta.dirname,', to);
      if (of === 'another cacheDir')
        replaceText(tree, path, "cacheDir: '../../", "cacheDir: '../");

      const { nextSteps } = await nameWebByStack(tree);

      assert.ok(generatedFile(tree, path).includes(to));
      assert.doesNotMatch(generatedFile(tree, path), /portless|conditions/i);
      assert.deepEqual(nextSteps, [
        step(
          `${path} is not the one react-app wrote, so it stays, and apps/web cannot import a library that has no dist, as in its container. By hand: import defaultClientConditions from vite, and give the config resolve: { conditions: ['@acme/source', ...defaultClientConditions] }`,
        ),
        movedStep(),
        servedStep(),
        clonesStep(originInClones),
      ]);
    }),
);

test('a Dockerfile of --bundler=none that a person changed stays, with one next step', async () => {
  const tree = await before(signedIn, 'none');
  replaceIn(tree, 'Dockerfile', [
    ['COPY . .\nRUN NODE_ENV', 'COPY . .\nRUN ./prepare.sh\nRUN NODE_ENV'],
  ]);
  const dockerfile = generatedFile(tree, `${root}/Dockerfile`);

  const { nextSteps } = await nameWebByStack(tree);

  assert.equal(generatedFile(tree, `${root}/Dockerfile`), dockerfile);
  assert.deepEqual(nextSteps, [
    step(
      'apps/backend/Dockerfile is not the one node-app wrote, so it stays, and it has no stage source, which the service of the web app builds. By hand: give the stage that runs npm ci and COPY . . the name source, and write FROM source AS build above the line that builds the projects',
    ),
    movedStep(),
    servedStep(),
    clonesStep(originInClones),
  ]);
});

test('a telemetry-mcp with labels of a person gets the one of portless beside them', async () => {
  const tree = await before();
  replaceText(
    tree,
    'compose.yml',
    '  telemetry-mcp:\n    profiles',
    '  telemetry-mcp:\n    labels:\n      team: data # ours\n    profiles',
  );

  const { nextSteps } = await nameWebByStack(tree);

  assert.match(
    generatedFile(tree, 'compose.yml'),
    /labels:\n {6}team: data # ours\n {6}portless\.enable: ['"]false['"]\n/,
  );
  assert.deepEqual(nextSteps, [
    movedStep(),
    servedStep(),
    clonesStep(originInClones),
  ]);
});

test('a telemetry-mcp whose labels are a list gets one next step until the list has the label', async () => {
  const tree = await before();
  const list = '\n  telemetry-mcp:\n    labels:\n      - team=data\n';
  replaceText(tree, 'compose.yml', '\n  telemetry-mcp:\n', list);

  const { nextSteps } = await nameWebByStack(tree);
  replaceText(
    tree,
    'compose.yml',
    list,
    `${list}      - portless.enable=false\n`,
  );
  const second = await nameWebByStack(tree);

  assert.deepEqual(nextSteps, [
    movedStep(),
    servedStep(),
    step(
      'telemetry-mcp in compose.yml has an anchor or labels that are no map, so it stays, and portless compose moves the port that .mcp.json names. By hand: give it the label portless.enable=false',
    ),
    clonesStep(originInClones),
  ]);
  assert.deepEqual(second.nextSteps, []);
});

test('a service of another thing with the name of the web app stays, and the old targets of the two go', async () => {
  const tree = await before();
  replaceText(
    tree,
    'compose.yml',
    'services:\n',
    'services:\n  web:\n    image: nginx\n',
  );
  const untouched = fileContents(tree);

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(changed(tree, untouched), [
    'apps/backend/package.json',
    'apps/web/package.json',
    'apps/web/vite.config.ts',
    'nx.json',
  ]);
  assert.deepEqual(nextSteps, [
    step(
      'apps/web gets no service in compose.yml, and so no portless target: the service web is there and does not mount apps/web. Give one of the two another name.',
    ),
    step(goneText('web')),
    portKeptStep,
  ]);
});

test('with a compose.yml that is no YAML the old targets go, and the steps say why', async () => {
  const tree = await before();
  tree.write('compose.yml', 'services: [');
  const untouched = fileContents(tree);

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(changed(tree, untouched), [
    'apps/backend/package.json',
    'apps/web/package.json',
    'apps/web/vite.config.ts',
    'nx.json',
  ]);
  assert.equal(nextSteps.length, 3);
  assert.match(
    nextSteps[0] ?? '',
    /^name-web-by-stack: apps\/web gets no service\. compose\.yml is not valid YAML: /,
  );
});

/** Gives serve of the backend another value than node-app wrote. */
function serveAs(tree: Tree, serve: object): void {
  updateJson(
    tree,
    `${root}/package.json`,
    (manifest: { nx: { targets: object } }) => {
      Object.assign(manifest.nx.targets, { serve });
      return manifest;
    },
  );
}

const targetsOf = (tree: Tree, app: string) =>
  readManifest(tree, `apps/${app}/package.json`).nx.targets;

test('the target of a backend starts all that its serve starts, with its flags, options and dependsOn, and the step says which ports move', async () => {
  const tree = await before(backendAlone, 'esbuild', []);
  serveAs(tree, {
    command: 'docker compose --profile mail up --build --watch backend mail',
    dependsOn: ['^up', 'seed'],
    options: { env: { MODE: 'full' } },
  });

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(targetsOf(tree, 'backend').portless, {
    command: 'portless compose --profile mail up --build --watch backend mail',
    dependsOn: ['^up', 'seed'],
    options: { env: { '...': true, MODE: 'full' } },
  });
  assert.deepEqual(nextSteps, [
    backendMovedStep,
    step(
      "npx nx run @acme/backend:portless also starts mail, as serve does, and portless moves each published HTTP port of the services that it starts. A service with the label portless.enable: 'false' in compose.yml keeps its port",
    ),
    clonesStep(),
  ]);
});

test('a backend alone that serves on this machine loses its target, with its serve to run', async () => {
  const tree = await before(backendAlone, 'esbuild', []);
  serveAs(tree, { command: 'node src/server.ts' });

  const { nextSteps } = await nameWebByStack(tree);

  assert.equal(targetsOf(tree, 'backend').portless, undefined);
  assert.deepEqual(nextSteps, [
    step(
      `${backendGone}, because serve of apps/backend runs on this machine, and portless compose names only what runs in the stack. Run npx nx run @acme/backend:serve. For a name, give serve the command "docker compose up --build --watch backend" and run npx nx g @zukhruf/nx:node-app apps/backend, which writes the target`,
    ),
  ]);
});

test('a paired web app with no portless target gets the one of pair, and the backend trusts its address', async () => {
  const tree = await before();
  updateJson(
    tree,
    'apps/web/package.json',
    (manifest: { nx: { targets: object } }) => {
      Reflect.deleteProperty(manifest.nx.targets, 'portless');
      return manifest;
    },
  );
  const envs = ['.env.example', '.env'].map((file) => `${root}/${file}`);
  for (const path of envs)
    replaceText(tree, path, `localhost:5173,${old}\n`, 'localhost:5173\n');

  const { nextSteps } = await nameWebByStack(tree);
  const second = await nameWebByStack(tree);

  assert.deepEqual(targetsOf(tree, 'web').portless, {
    command: 'portless compose up --build --watch web',
    syncGenerators: ['@juristr/nx-tailwind-sync:source-directives'],
  });
  for (const path of envs)
    assert.ok(generatedFile(tree, path).includes(`localhost:5173,${origin}\n`));
  assert.deepEqual(nextSteps, [
    step(
      `apps/web had no portless target and has one now: npx nx run @acme/web:portless starts it in the stack, at ${address}`,
    ),
    servedStep(),
    clonesStep(
      `In each one, add ${origin} to ALLOWED_ORIGINS of ${root}/.env. `,
    ),
  ]);
  assert.deepEqual(second.nextSteps, []);
});

test('the port that a person gave the dev server stays in vite.config.ts, and its service serves on the port that it publishes', async () => {
  const tree = await before();
  const path = 'apps/web/vite.config.ts';
  replaceText(tree, path, '          : 5173,\n', '          : 5180,\n');

  await nameWebByStack(tree);

  assert.match(
    generatedFile(tree, path),
    /server: \{\n {6}port: 5180,\n {6}allowedHosts:/,
  );
  const compose = generatedFile(tree, 'compose.yml');
  assert.match(compose, / @acme\/web:dev --host 0\.0\.0\.0 --port 5173 /);
  assert.match(compose, /- 127\.0\.0\.1::5173\n/);
});

test('a vite.config.ts whose lines for portless a person changed keeps them, with one next step', async () => {
  const tree = await before();
  const path = 'apps/web/vite.config.ts';
  replaceText(tree, path, 'clientPort: 443', 'clientPort: 8443');

  const { nextSteps } = await nameWebByStack(tree);

  assert.match(
    generatedFile(tree, path),
    /ws: underPortless \? \{ clientPort: 8443,/,
  );
  assert.deepEqual(nextSteps, [
    step(
      `${path} is not the one react-app wrote, so it keeps what it does under portless, which starts no dev server on this machine now. By hand: take process.env.PORTLESS_URL out, with the port, the host and the ws that depend on it`,
    ),
    movedStep(),
    servedStep(),
    clonesStep(originInClones),
  ]);
});

test('nx.json loses the settings of portless when no portless target is left', async () => {
  const tree = generatorTree();
  await reactAppGenerator(tree, { directory: 'apps/web' });
  restoreWeb(tree, 'web');
  const today = generatedFile(tree, 'nx.json');
  updateJson(tree, 'nx.json', (nxJson: { targetDefaults: object }) => {
    Object.assign(nxJson.targetDefaults, {
      portless: proxySettings,
    });
    return nxJson;
  });

  await nameWebByStack(tree);

  assert.deepEqual(
    JSON.parse(generatedFile(tree, 'nx.json')),
    JSON.parse(today),
  );
});

const proxyDefault = (tree: Tree): unknown =>
  readJson<{ targetDefaults: { portless?: unknown } }>(tree, 'nx.json')
    .targetDefaults.portless;

function setProxyDefault(tree: Tree, portless: object | undefined): void {
  updateJson(tree, 'nx.json', (nxJson: { targetDefaults: object }) => {
    Object.assign(nxJson.targetDefaults, { portless });
    return nxJson;
  });
}

test('settings of portless in nx.json that a person changed stay when no portless target is left', async () => {
  const tree = generatorTree();
  await reactAppGenerator(tree, { directory: 'apps/web' });
  restoreWeb(tree, 'web');
  const settings = {
    options: { env: { ...proxySettings.options.env, PORTLESS_PORT: '8443' } },
  };
  setProxyDefault(tree, settings);

  await nameWebByStack(tree);

  assert.equal(targetsOf(tree, 'web').portless, undefined);
  assert.deepEqual(proxyDefault(tree), settings);
});

test('the pair that a step names brings the settings of portless back to nx.json', async () => {
  const tree = await before(async (workspace) => {
    await reactAppGenerator(workspace, { directory: 'apps/web' });
  });
  serveAs(tree, { command: 'node --watch src/server.ts' });

  await nameWebByStack(tree);
  const migrated = proxyDefault(tree);
  await pairGenerator(tree, { api: root, web: 'apps/web' });

  assert.equal(migrated, undefined);
  assert.deepEqual(proxyDefault(tree), proxySettings);
});

void test.each(
  [
    { of: 'a paired web app', stack: paired, webs: ['web'] },
    { of: 'a backend alone', stack: backendAlone, webs: [] },
  ],
  ({ of, stack, webs }) =>
    test(`the target of ${of} comes with the settings of portless in nx.json`, async () => {
      const tree = await before(stack, 'esbuild', webs);
      setProxyDefault(tree, undefined);

      await nameWebByStack(tree);

      assert.deepEqual(proxyDefault(tree), proxySettings);
    }),
);

const unreadServes = [
  {
    of: 'options.command',
    serve: {
      executor: 'nx:run-commands',
      options: { command: 'docker compose up --build --watch backend' },
    },
  },
  {
    of: 'commands',
    serve: {
      executor: 'nx:run-commands',
      options: { commands: ['docker compose up --build --watch backend'] },
    },
  },
  {
    of: 'a variable before it',
    serve: { command: 'COMPOSE_BAKE=1 docker compose up --build backend' },
  },
  {
    of: 'a quoted service',
    serve: { command: 'docker compose up --build --watch "backend"' },
  },
  {
    of: 'no service',
    serve: { command: 'docker compose up --build --watch' },
  },
  {
    of: 'a second command after ;',
    serve: { command: 'docker compose up backend; docker compose stop db' },
  },
  {
    of: 'a second command after &&',
    serve: {
      command:
        'docker compose up --detach backend && docker compose logs --follow backend',
    },
  },
  {
    of: 'a flag of docker',
    serve: { command: 'docker --context=remote compose up --build backend' },
  },
];

void test.each(unreadServes, ({ of, serve }) =>
  test(`a Compose serve with ${of} gets no target but the one to write by hand`, async () => {
    const tree = await before(backendAlone, 'esbuild', []);
    serveAs(tree, serve);

    const { nextSteps } = await nameWebByStack(tree);

    assert.equal(targetsOf(tree, 'backend').portless, undefined);
    assert.deepEqual(nextSteps, [
      step(
        `${backendGone}, because serve of apps/backend is a Compose command that this migration does not read. Run npx nx run @acme/backend:serve. For a name, when serve starts the service backend, write this portless target by hand, with the flags, services and options of serve: {"command":"portless compose up --build --watch backend","options":{"env":{"...":true,"PORTLESS_UNPRIVILEGED":"1","PORTLESS_HTTPS":"1"}}}`,
      ),
    ]);
  }),
);

test('a serve that starts a database with Compose and then the backend with node runs on this machine', async () => {
  const tree = await before(backendAlone, 'esbuild', []);
  serveAs(tree, {
    command: 'docker compose up --detach db && node src/server.ts',
  });

  const { nextSteps } = await nameWebByStack(tree);

  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /because serve of apps\/backend runs on this machine/,
  );
});

test('a paired backend whose Compose serve is not read is never said to run on this machine', async () => {
  const tree = await before();
  serveAs(tree, { command: 'docker compose up --build --watch "backend"' });

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(nextSteps, [
    movedStep(),
    step(
      'serve of apps/backend is a Compose command that this migration does not read, and the service web sends /api to the service backend, so /api answers only while that one runs. Check that serve starts it',
    ),
    step(
      `serve of apps/backend is a Compose command that this generator does not read, so ALLOWED_ORIGINS gets no origin of portless. Add ${address} to it in apps/backend/.env.`,
    ),
    servedStep('web', 'virtual', 'the service backend'),
    clonesStep(),
  ]);
});

test('a paired backend whose serve has a second command is served in the stack', async () => {
  const tree = await before();
  serveAs(tree, {
    command:
      'docker compose up --build --watch backend; docker compose stop db',
  });

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(nextSteps, [
    movedStep(),
    servedStep(),
    clonesStep(originInClones),
  ]);
});

test('a web app with the target of a person and a backend that serves on this machine gets the step of /api, and the reason of the backend is its serve', async () => {
  const tree = await before();
  serveAs(tree, { command: 'node src/server.ts' });
  replaceText(tree, 'apps/web/package.json', '--name web.acme', '--name mine');

  const { nextSteps } = await nameWebByStack(tree);

  assert.deepEqual(nextSteps, [
    step(
      `the portless target of apps/web is not the one that the generators wrote, so it stays. To open the web app at ${address}, give it {"command":"portless compose up --build --watch web","syncGenerators":["@juristr/nx-tailwind-sync:source-directives"]}, and add that address to ALLOWED_ORIGINS of apps/backend`,
    ),
    step(
      'serve of apps/backend runs on this machine, and the service web sends /api to the service backend, so /api answers only while that one runs. Give serve the command "docker compose up --build --watch backend"',
    ),
    step(
      `${backendGone}, because serve of apps/backend runs on this machine, and portless compose names only what runs in the stack. Run npx nx run @acme/backend:serve`,
    ),
  ]);
});

void test.each(
  [
    { of: 'a port of a person', to: '5180', at: ' at http://localhost:5180' },
    {
      of: 'a port that is no number',
      to: 'Number(process.env.WEB_PORT)',
      at: '',
    },
  ],
  ({ of, to, at }) =>
    test(`the step of a web app that lost its target follows ${of} in vite.config.ts`, async () => {
      const tree = generatorTree();
      await reactAppGenerator(tree, { directory: 'apps/web' });
      restoreWeb(tree, 'web');
      replaceText(
        tree,
        'apps/web/vite.config.ts',
        '          : 5173,\n',
        `          : ${to},\n`,
      );

      const { nextSteps } = await nameWebByStack(tree);

      assert.equal(
        nextSteps.at(-1),
        step(
          `${goneText('web', at)}, or pair it with a backend: npx nx g @zukhruf/nx:pair --api <backend> --web apps/web writes a target that names it by the stack`,
        ),
      );
    }),
);
