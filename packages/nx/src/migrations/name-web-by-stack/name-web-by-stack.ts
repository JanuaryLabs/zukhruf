import { isDeepStrictEqual } from 'node:util';

import {
  type NxJsonConfiguration,
  type Tree,
  formatFiles,
  getProjects,
  joinPathFragments,
  readJson,
  updateJson,
} from '@nx/devkit';

import {
  type AppDirectory,
  appDirectory,
  projectNameOf,
} from '../../generators/app-directory.ts';
import {
  authClientPath,
  stackAddress,
  stackOrigin,
  trustPortless,
} from '../../generators/auth/web-origin.ts';
import { ComposeFileError } from '../../generators/compose.ts';
import { buildsApp } from '../../generators/node-app/image/compose-service.ts';
import { builtProjects } from '../../generators/node-app/image/image.ts';
import { keepMcpPort } from '../../generators/node-app/image/telemetry.ts';
import {
  declaredPort,
  hostPortVariable,
} from '../../generators/node-app/node-app.ts';
import {
  portlessCommand,
  serveCommand,
} from '../../generators/node-app/project/package-json.ts';
import {
  isServedInStack,
  portlessOfServe,
  servedServices,
  usesCompose,
} from '../../generators/node-app/served-in-stack.ts';
import {
  addWebService,
  removeBackendTarget,
  serveInStack,
  webTarget,
} from '../../generators/pair/web-service.ts';
import {
  addPortlessProxyEnv,
  configurePortlessProxy,
  portlessProxyEnv,
} from '../../generators/portless-env.ts';
import {
  cacheDirTs,
  sourceConditionTs,
  viteImport,
} from '../../generators/react-app/files.ts';
import { workspaceScope } from '../../generators/workspace-scope.ts';
import { edit } from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import {
  type ProjectManifest,
  nodeAppRoots,
  projectRootsWith,
  updateJsonIfChanged,
} from '../workspace.ts';
import { hostname, moveOrigin, originsOf } from './move-origin.ts';
import {
  buildStageBefore,
  copyBefore,
  devPortBefore,
  portlessBefore,
  underPortlessBefore,
  viteImportBefore,
} from './written-before-stack-name.ts';

const name = 'name-web-by-stack';

interface App extends AppDirectory {
  projectName: string;
  /** What its portless target was before this run: none, the one of the generators with its address, the one of today, or the one of a person. */
  target: { of: 'none' | 'stack' | 'person' } | { of: 'scope'; old: string };
}

interface Pair {
  api: App;
  web: App;
}

/**
 * #11705, ADR 0044: portless names an app by the stack, and nothing by the
 * scope. The dev server of a paired web app is a service of compose.yml, whose
 * target starts it; a backend alone has a target of its own; and a web app
 * with no backend has none.
 */
export default async function nameWebByStack(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const apis = nodeAppRoots(tree).map((root) => readApp(tree, root, 'serve'));
  const vites = projectRootsWith(tree, 'vite.config.ts')
    // Nx names a package with no name by its folder, and react-app writes none.
    .filter((root) => manifestOf(tree, root).name !== undefined)
    .map((root) => readApp(tree, root, 'dev'));
  const pairs = apis.flatMap((api) => pairsOf(tree, api, vites));
  const paired = new Set(pairs.map(({ web }) => web));
  // A UI package has a vite.config.ts too, with no line for portless.
  const webs = vites.filter(
    (vite) =>
      paired.has(vite) ||
      vite.target.of !== 'none' ||
      readsPortless(viteConfigOf(tree, vite)),
  );
  const nextSteps = [
    ...webs.flatMap((web) => [
      ...readSource(tree, web),
      ...dropPortlessBranch(tree, web),
    ]),
    ...[...new Set(pairs.map(({ api }) => api))].flatMap((api) =>
      nameSourceStage(tree, api),
    ),
    ...webs
      .filter((web) => !paired.has(web))
      .flatMap((web) => leaveAlone(tree, web)),
    ...moveToStack(tree, { apis, pairs }),
  ].map((step) => `${name}: ${step}`);
  dropPortlessDefault(tree);
  await formatFiles(tree);
  return { nextSteps };
}

function readApp(tree: Tree, root: string, runs: 'dev' | 'serve'): App {
  const app = { ...appDirectory(root), projectName: projectNameOf(tree, root) };
  const target = portlessOf(tree, root);
  return { ...app, target: kindOf(target, portlessBefore(app, runs)) };
}

const manifestOf = (tree: Tree, root: string) =>
  readJson<ProjectManifest>(tree, `${root}/package.json`);

const portlessOf = (tree: Tree, root: string) =>
  manifestOf(tree, root).nx?.targets?.['portless'];

function kindOf(
  target: { command?: string } | undefined,
  before: RegExp,
): App['target'] {
  if (target === undefined) return { of: 'none' };
  const { command = '' } = target;
  const host = before.exec(command)?.[1];
  if (host !== undefined && isDeepStrictEqual(target, { command }))
    return { of: 'scope', old: `https://${host}.localhost` };
  return { of: startsInStack(target) ? 'stack' : 'person' };
}

const startsInStack = (target: object | undefined): boolean =>
  /\bportless compose\b.* up\b/.test(JSON.stringify(target ?? {}));

function writePortless(tree: Tree, root: string, target?: object): void {
  updateJson(tree, `${root}/package.json`, (manifest: ProjectManifest) => {
    const targets = manifest.nx?.targets ?? {};
    if (target === undefined) delete targets['portless'];
    else Object.assign(targets, { portless: target });
    return manifest;
  });
}

/** The web apps of a backend. Its Dockerfile names only the one that pair gave it last, so the client in src/api.ts tells the others. */
function pairsOf(tree: Tree, api: App, vites: App[]): Pair[] {
  const path = (file: string) => joinPathFragments(api.projectRoot, file);
  const [, ...built] = builtProjects(
    tree.read(path('Dockerfile'), 'utf-8') ?? '',
    api.projectName,
  );
  const client = tree.exists(path('.sdk-it/package.json'))
    ? readJson<{ name: string }>(tree, path('.sdk-it/package.json')).name
    : undefined;
  return vites
    .filter(
      ({ projectName, projectRoot }) =>
        built.includes(projectName) ||
        (client !== undefined &&
          tree
            .read(joinPathFragments(projectRoot, 'src/api.ts'), 'utf-8')
            ?.includes(`from '${client}'`)),
    )
    .map((web) => ({ api, web }));
}

const viteConfigPath = ({ projectRoot }: AppDirectory) =>
  joinPathFragments(projectRoot, 'vite.config.ts');

const viteConfigOf = (tree: Tree, web: AppDirectory) =>
  tree.read(viteConfigPath(web), 'utf-8') ?? '';

const readsPortless = (config: string) => config.includes('PORTLESS_URL');

/** Takes what vite.config.ts has for a dev server that portless starts away. */
function dropPortlessBranch(tree: Tree, web: App): string[] {
  const config = viteConfigOf(tree, web);
  // The target of a person can start the dev server with portless, which then gives it its port.
  if (web.target.of === 'person' || !readsPortless(config)) return [];
  const path = viteConfigPath(web);
  const isWritten =
    devPortBefore.test(config) &&
    underPortlessBefore.every(([before]) => config.includes(before));
  const moved = underPortlessBefore.reduce(
    (text, [before, after]) => text.replace(before, () => after),
    config.replace(devPortBefore, '      port: $1,\n'),
  );
  if (!isWritten || moved.includes('underPortless'))
    return [
      `${path} is not the one react-app wrote, so it keeps what it does under portless, which starts no dev server on this machine now. By hand: take process.env.PORTLESS_URL out, with the port, the host and the ws that depend on it`,
    ];
  tree.write(path, moved);
  return [];
}

/** The proxy settings of nx.json have no use in a workspace with no portless target. Settings that a person changed stay. */
function dropPortlessDefault(tree: Tree): void {
  const projects = [...getProjects(tree).values()];
  if (projects.some(({ targets }) => targets?.['portless'] !== undefined))
    return;
  const written: NxJsonConfiguration = {};
  addPortlessProxyEnv(written);
  const nxJson = readJson<NxJsonConfiguration>(tree, 'nx.json');
  updateJsonIfChanged(tree, 'nx.json', nxJson, ({ targetDefaults }) => {
    if (
      isDeepStrictEqual(
        targetDefaults?.['portless'],
        written.targetDefaults?.['portless'],
      )
    )
      delete targetDefaults?.['portless'];
  });
}

/** Gives Vite the condition of the source of a library. */
function readSource(tree: Tree, web: App): string[] {
  const path = viteConfigPath(web);
  const scope = workspaceScope(tree);
  const config = viteConfigOf(tree, web);
  if (config.includes(`@${scope}/source`)) return [];
  const cacheDir = cacheDirTs(web);
  const moved = /\bresolve\s*[:,]/.test(config)
    ? undefined
    : edit(config, [
        [viteImportBefore, viteImport],
        [cacheDir, cacheDir + sourceConditionTs(scope)],
      ]);
  if (moved === undefined)
    return [
      `${path} is not the one react-app wrote, so it stays, and ${web.projectRoot} cannot import a library that has no dist, as in its container. By hand: import defaultClientConditions from vite, and give the config resolve: { conditions: ['@${scope}/source', ...defaultClientConditions] }`,
    ];
  tree.write(path, moved);
  return [];
}

/** Gives the Dockerfile of --bundler=none the stage `source`, which the service of the web app builds. */
function nameSourceStage(tree: Tree, { projectRoot }: AppDirectory): string[] {
  const path = joinPathFragments(projectRoot, 'Dockerfile');
  const dockerfile = tree.read(path, 'utf-8') ?? '';
  if (/^FROM\s.*\sAS\s+source\s*$/im.test(dockerfile)) return [];
  const moved = edit(dockerfile, [
    [buildStageBefore, buildStageBefore.replace(' AS build', ' AS source')],
    [
      copyBefore,
      copyBefore.replace('COPY . .\n', 'COPY . .\n\nFROM source AS build\n'),
    ],
  ]);
  if (moved === undefined)
    return [
      `${path} is not the one node-app wrote, so it stays, and it has no stage source, which the service of the web app builds. By hand: give the stage that runs npm ci and COPY . . the name source, and write FROM source AS build above the line that builds the projects`,
    ];
  tree.write(path, moved);
  return [];
}

function goneStep(tree: Tree, web: App, old: string): string {
  const port = devPortOf(viteConfigOf(tree, web));
  const at = port === undefined ? '' : ` at http://localhost:${port}`;
  return `the portless target of ${web.projectRoot}, which served ${old}, is gone. Open the web app with npx nx run ${web.projectName}:dev${at}`;
}

/** The port of the dev server, when vite.config.ts has it as a number. */
const devPortOf = (config: string): string | undefined =>
  (devPortBefore.exec(config) ??
    /\bserver: \{[^{}]*?\bport: (\d+)(?=\s*[,}])/.exec(config))?.[1];

/** A web app with no backend has no portless target. */
function leaveAlone(tree: Tree, web: App): string[] {
  const { projectRoot, target } = web;
  if (target.of === 'person') return [changedStep(web)];
  if (target.of !== 'scope') return [];
  writePortless(tree, projectRoot);
  return [
    `${goneStep(tree, web, target.old)}, or pair it with a backend: npx nx g @zukhruf/nx:pair --api <backend> --web ${projectRoot} writes a target that names it by the stack`,
  ];
}

const changedStep = ({ projectRoot }: App) =>
  `the portless target of ${projectRoot} is not the one that the generators wrote, so it stays`;

function moveToStack(
  tree: Tree,
  { apis, pairs }: { apis: App[]; pairs: Pair[] },
): string[] {
  const olds = [...apis, ...pairs.map(({ web }) => web)].flatMap(
    ({ target }) => (target.of === 'scope' ? [target.old] : []),
  );
  const steps: string[] = [];
  const inOtherClones: string[] = [];
  /** The apps that a target of today starts. */
  const inStack = new Set<App>();
  let hasWebService = false;
  const move = (app: App, api: App, old: string) => {
    const origins = moveOrigins(tree, { app, api, old, olds });
    steps.push(...origins.steps);
    if (origins.moved !== undefined)
      inOtherClones.push(
        `write ${origins.moved} in place of ${old} in ALLOWED_ORIGINS of ${api.projectRoot}/.env`,
      );
  };

  for (const pair of pairs) {
    const { api, web } = pair;
    const { target } = web;
    const byHand = addService(tree, pair);
    if (byHand !== undefined) {
      steps.push(byHand);
      if (target.of !== 'scope') continue;
      writePortless(tree, web.projectRoot);
      steps.push(goneStep(tree, web, target.old));
      continue;
    }
    hasWebService = true;
    if (target.of === 'person') {
      steps.push(
        `${changedStep(web)}. To open the web app at ${stackAddress(tree, web.name)}, give it ${JSON.stringify(webTarget(web.name))}, and add that address to ALLOWED_ORIGINS of ${api.projectRoot}`,
        ...apiSteps(tree, pair),
      );
      continue;
    }
    if (target.of !== 'stack' && !inStack.has(web)) {
      writePortless(tree, web.projectRoot);
      serveInStack(tree, web);
      steps.push(
        target.of === 'scope'
          ? movedStep(tree, web, target.old)
          : `${web.projectRoot} had no portless target and has one now: npx nx run ${web.projectName}:portless starts it in the stack, at ${stackAddress(tree, web.name)}`,
      );
      steps.push(...apiSteps(tree, pair));
    }
    inStack.add(web);
    if (target.of === 'scope') move(web, api, target.old);
    if (target.of === 'none') {
      const trusted = trustNewTarget(tree, pair);
      steps.push(...trusted.steps);
      if (trusted.origin !== undefined)
        inOtherClones.push(
          `add ${trusted.origin} to ALLOWED_ORIGINS of ${api.projectRoot}/.env`,
        );
    }
  }

  for (const api of apis) {
    const webs = pairs.filter((pair) => pair.api === api).map(({ web }) => web);
    const web = webs.find((app) => inStack.has(app));
    steps.push(...moveBackend(tree, api, { web, webs }));
    const isServed = startsInStack(portlessOf(tree, api.projectRoot));
    if (isServed) inStack.add(api);
    if (api.target.of === 'scope' && (isServed || web !== undefined))
      move(api, api, api.target.old);
  }

  if (inStack.size > 0 || hasWebService) {
    const mcpStep = keepMcpPort(tree);
    if (mcpStep !== undefined) steps.push(mcpStep);
  }
  if (
    inOtherClones.length > 0 ||
    [...inStack].some(({ target }) => target.of === 'scope')
  )
    steps.push(
      `the .env files are not in Git, so each other clone keeps its own. ${inOtherClones.length === 0 ? '' : `In each one, ${inOtherClones.join(', and ')}. `}A COMPOSE_PROJECT_NAME in the root .env of a clone names its stack, and so its address`,
    );
  return steps;
}

const runsOnHost = (tree: Tree, api: App): boolean =>
  !isServedInStack(tree, api) && !usesCompose(tree, api);

/** What /api of the service of a web app needs, when serve of the backend is not known to start its service. */
function apiSteps(tree: Tree, { api, web }: Pair): string[] {
  if (isServedInStack(tree, api)) return [];
  const needs = `and the service ${web.name} sends /api to the service ${api.name}, so /api answers only while that one runs`;
  return [
    runsOnHost(tree, api)
      ? `serve of ${api.projectRoot} runs on this machine, ${needs}. Give serve the command "${serveCommand(api.name)}"`
      : `serve of ${api.projectRoot} is a Compose command that this migration does not read, ${needs}. Check that serve starts it`,
  ];
}

/** Has the backend trust the address of a web app that had no portless target, when auth wired the two. `origin` is there when .env.example got it. */
function trustNewTarget(
  tree: Tree,
  { api, web }: Pair,
): { steps: string[]; origin?: string } {
  const { projectRoot } = web;
  if (!tree.exists(joinPathFragments(projectRoot, authClientPath)))
    return { steps: [] };
  const example = joinPathFragments(api.projectRoot, '.env.example');
  const before = tree.read(example, 'utf-8');
  const step = trustPortless(tree, projectRoot, api);
  const { origin } = stackOrigin(tree, { service: web.name, projectRoot }, api);
  return {
    steps: step === undefined ? [] : [step],
    ...(origin === undefined || tree.read(example, 'utf-8') === before
      ? {}
      : { origin }),
  };
}

function movedStep(tree: Tree, app: App, old: string): string {
  const { projectRoot, projectName } = app;
  const address = stackAddress(tree, app.name);
  const names =
    address === old
      ? `Its address stays ${old}`
      : `Its address was ${old} and is ${address}: change what names the old one, such as a bookmark or the redirect URL of a sign-in provider`;
  return `npx nx run ${projectName}:portless now starts ${projectRoot} in the stack, and portless names it by the stack, which is the folder of the clone. ${names}`;
}

/** Gives a backend alone the target of today, and takes the one of a paired backend away. `web` is the paired app that has a target in the stack. */
function moveBackend(
  tree: Tree,
  api: App,
  { web, webs: [anyWeb] }: { web: App | undefined; webs: App[] },
): string[] {
  const { projectRoot, projectName, target } = api;
  if (anyWeb !== undefined) removeBackendTarget(tree, api);
  const portless = portlessOfServe(tree, api);
  if (target.of === 'person')
    return [
      anyWeb === undefined && portless !== undefined
        ? `${changedStep(api)}. A new backend gets ${JSON.stringify(portless)}`
        : changedStep(api),
    ];
  if (target.of !== 'scope') return [];

  writePortless(tree, projectRoot);
  const gone = `the portless target of ${projectRoot}, which served ${target.old}, is gone`;
  const serve = `npx nx run ${projectName}:serve`;
  if (web !== undefined)
    return [
      `${gone}. While ${isServedInStack(tree, api) ? serve : `the service ${api.name}`} runs, npx nx run ${web.projectName}:portless names the backend too, at ${stackAddress(tree, api.name)}`,
    ];
  const onHost = `${gone}, because serve of ${projectRoot} runs on this machine, and portless compose names only what runs in the stack. Run ${serve}`;
  if (anyWeb !== undefined)
    return [
      runsOnHost(tree, api)
        ? onHost
        : `${gone}, because it would move the port that /api of ${anyWeb.projectRoot} goes to. Run ${serve}`,
    ];
  if (portless === undefined)
    return [
      runsOnHost(tree, api)
        ? `${onHost}. For a name, give serve the command "${serveCommand(api.name)}" and run npx nx g @zukhruf/nx:node-app ${projectRoot}, which writes the target`
        : `${gone}, because serve of ${projectRoot} is a Compose command that this migration does not read. Run ${serve}. For a name, when serve starts the service ${api.name}, write this portless target by hand, with the flags, services and options of serve: ${JSON.stringify({ command: portlessCommand(api.name), options: { env: { '...': true, ...portlessProxyEnv } } })}`,
    ];
  if (!hasService(tree, api))
    return [
      `${gone}, because compose.yml has no service that builds it. Run npx nx g @zukhruf/nx:node-app ${projectRoot}, which writes the service and a target that names the backend by the stack`,
    ];
  writePortless(tree, projectRoot, portless);
  configurePortlessProxy(tree);
  const others = servedServices(tree, api).filter(
    (service) => service !== api.name,
  );
  return [
    `${movedStep(tree, api, target.old)}. While npx nx run ${projectName}:portless runs, the app answers there and not on ${hostPortVariable(api.name)}`,
    ...(others.length === 0
      ? []
      : [
          `npx nx run ${projectName}:portless also starts ${others.join(' and ')}, as serve does, and portless moves each published HTTP port of the services that it starts. A service with the label portless.enable: 'false' in compose.yml keeps its port`,
        ]),
  ];
}

function hasService(tree: Tree, api: App): boolean {
  try {
    return buildsApp(tree, api);
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return false;
  }
}

/** Returns what to do by hand when compose.yml cannot get the service. */
function addService(tree: Tree, { api, web }: Pair): string | undefined {
  const port = declaredPort(tree, api.projectRoot);
  if (port === undefined)
    return `${api.projectRoot}/.env.example has no line PORT=<number>, so ${web.projectRoot} gets no service. Add the line, then run npx nx g @zukhruf/nx:pair --api ${api.projectRoot} --web ${web.projectRoot}`;
  try {
    return addWebService(tree, { web, api: { ...api, port } });
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return `${web.projectRoot} gets no service. ${error.message}`;
  }
}

/** Moves the origin that the old name of an app gave ALLOWED_ORIGINS of a backend. `moved` is the new one, when a file got it. */
function moveOrigins(
  tree: Tree,
  { app, api, old, olds }: { app: App; api: App; old: string; olds: string[] },
): { steps: string[]; moved?: string } {
  const { projectRoot } = app;
  const address = stackAddress(tree, app.name);
  const { origin, step } = stackOrigin(
    tree,
    { service: app.name, projectRoot },
    api,
  );
  const files = ['.env.example', '.env'].flatMap((file) => {
    const path = joinPathFragments(api.projectRoot, file);
    const text = tree.read(path, 'utf-8');
    // auth trusts the web app only, so a list that lacks the backend is as auth wrote it.
    const isAsWritten =
      app === api &&
      !originsOf(text ?? '').some((item) => hostname(item) === hostname(old));
    return text === null || isAsWritten ? [] : [{ path, text }];
  });
  if (origin === undefined) {
    const isTold =
      step !== undefined &&
      files.some(({ text }) => {
        const origins = originsOf(text);
        return origins.includes(old) && !origins.includes(address);
      });
    return { steps: isTold ? [step] : [] };
  }

  const steps: string[] = [];
  let isMoved = false;
  for (const { path, text } of files) {
    const next = moveOrigin(text, { old, origin, known: [...olds, address] });
    steps.push(
      ...next.byHand.map((byHand) => `ALLOWED_ORIGINS of ${path} ${byHand}`),
    );
    if (next.text === text) continue;
    tree.write(path, next.text);
    isMoved = true;
  }
  if (!isMoved) return { steps };
  return {
    steps: step === undefined ? steps : [...steps, step],
    moved: origin,
  };
}
