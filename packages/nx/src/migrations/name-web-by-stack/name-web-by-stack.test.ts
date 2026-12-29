import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';
import { parseDocument } from 'yaml';

import authGenerator from '../../generators/auth/generator.ts';
import type { Bundler } from '../../generators/node-app/server-build/server-builds.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import {
  type Stack,
  backendAlone,
  backendToday,
} from '../../testing/backend-today.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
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

const clonesStep = (edits = '') =>
  step(
    `the .env files are not in Git, so each other clone keeps its own. ${edits}A COMPOSE_PROJECT_NAME in the root .env of a clone names its stack, and so its address`,
  );

const originInClones = `In each one, write ${origin} in place of ${old} in ALLOWED_ORIGINS of ${root}/.env. `;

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

/** The files that differ from `untouched`. */
const changed = (
  tree: Tree,
  untouched: ReadonlyMap<string, string | undefined>,
): string[] =>
  [...fileContents(tree)]
    .filter(([path, content]) => untouched.get(path) !== content)
    .map(([path]) => path)
    .toSorted();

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

test('a portless target with a command of a person stays with one next step, and so do its origin and its lines in vite.config.ts, and the target of the backend goes', async () => {
  const tree = await before();
  updateJson(
    tree,
    'apps/web/package.json',
    (manifest: { nx: { targets: object } }) => {
      Object.assign(manifest.nx.targets, {
        portless: { command: 'portless --name mine -- npm start' },
      });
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
  assert.match(generatedFile(tree, 'apps/web/vite.config.ts'), /PORTLESS_URL/);
});

test('an ALLOWED_ORIGINS with single quotes gets one next step', async () => {
  const value = `'http://localhost:5173,${old}'`;
  const byHand = `is in single quotes, in which Compose fills in no variable, so it stays. By hand: write it in double quotes, with ${origin} in place of ${old}`;
  const tree = await before();
  const path = `${root}/.env`;
  const line = `ALLOWED_ORIGINS=http://localhost:5173,${old}\n`;
  replaceText(tree, path, line, `ALLOWED_ORIGINS=${value}\n`);
  const text = generatedFile(tree, path);

  const { nextSteps } = await nameWebByStack(tree);

  assert.equal(
    generatedFile(tree, path),
    text.replace(value, () => `'http://localhost:5173,${old}'`),
  );
  assert.deepEqual(nextSteps, [
    movedStep(),
    step(`ALLOWED_ORIGINS of ${path} ${byHand}`),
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
