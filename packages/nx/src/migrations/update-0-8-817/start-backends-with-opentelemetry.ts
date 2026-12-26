import { isDeepStrictEqual } from 'node:util';

import {
  type Tree,
  formatFiles,
  joinPathFragments,
  readJson,
} from '@nx/devkit';

import { addMissingKeys } from '../../generators/add-keys.ts';
import { jsonOnlyEnv } from '../../generators/node-app/project/package-json.ts';
import {
  jsonOnlyLines,
  startCommand,
} from '../../generators/node-app/server-build/build-stages.ts';
import { start as bundleStart } from '../../generators/node-app/server-build/esbuild/dockerfile.ts';
import {
  buildTarget,
  esbuild,
} from '../../generators/node-app/server-build/esbuild/esbuild.ts';
import { start as sourceStart } from '../../generators/node-app/server-build/none/dockerfile.ts';
import { none } from '../../generators/node-app/server-build/none/none.ts';
import { appTs } from '../../generators/node-app/source/app.ts';
import { envExample } from '../../generators/node-app/source/env-example.ts';
import { envTs } from '../../generators/node-app/source/env.ts';
import { testingServerTs } from '../../generators/node-app/source/harness.ts';
import { instrumentationTs } from '../../generators/node-app/source/instrumentation.ts';
import { loggingTs } from '../../generators/node-app/source/logging.ts';
import { serverTs } from '../../generators/node-app/source/server.ts';
import { preloadArguments } from '../../generators/node-app/start-command.ts';
import { appPackageVersions as versions } from '../../generators/versions.ts';
import { silencedWarnings } from '../update-0-8-639/move-backends-to-zukhruf-evlog.ts';
import { nodeAppRoots, updateJsonIfChanged } from '../workspace.ts';

const name = 'start-backends-with-opentelemetry';

const adr =
  'https://github.com/JanuaryLabs/zukhruf/blob/main/packages/nx/docs/adr/0042-node-app-writes-an-opentelemetry-start-and-node-loads-env-and-instrumentation-before-the-server.md';

const preloadFlags = preloadArguments('src', 'ts').join(' ');

const packages = {
  '@hono/otel': versions['@hono/otel'],
  '@opentelemetry/api': versions['@opentelemetry/api'],
  '@opentelemetry/sdk-node': versions['@opentelemetry/sdk-node'],
  '@opentelemetry/semantic-conventions':
    versions['@opentelemetry/semantic-conventions'],
};

/** The parts of a backend's package.json that this migration reads. */
interface Manifest {
  dependencies?: Record<string, string>;
  nx?: { targets?: { build?: BuildTarget; serve?: ServeTarget } };
}

interface BuildTarget {
  executor?: string;
  options?: { esbuildOptions?: object };
}

interface ServeTarget {
  command?: string;
  executor?: string;
  options?: { command?: string; env?: Record<string, string> };
}

/**
 * The edits of a file, each the text that node-app wrote before and the one
 * that it writes now. auth, pair and prisma add lines to app.ts, env.ts,
 * server.ts, startup.ts and the harness, but none of these.
 */
type Edits = readonly (readonly [before: string, after: string])[];

/** The text that a generator writes from `start` to the end of the first `end` after it. */
function part(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  if (from === -1 || to === -1)
    throw new Error(`node-app writes no text from ${start} to ${end}`);
  return text.slice(from, to + end.length);
}

const compressImport = "import { compress } from 'hono/compress';\n";
const exceptionImport =
  "import { HTTPException } from 'hono/http-exception';\n";
const appEdits: Edits = [
  [
    `import { requestLogging } from '@zukhruf/evlog/hono';\nimport { Hono } from 'hono';\n${compressImport}`,
    part(appTs, 'import ', compressImport),
  ],
  [exceptionImport, part(appTs, exceptionImport, "'hono/route';\n")],
  [
    '  contextStorage(),\n  requestLogging(config),\n',
    part(appTs, '  contextStorage(),\n', '  requestLogging(config),\n'),
  ],
];

const logPretty = "  LOG_PRETTY: z.enum(['true', 'false']).optional(),\n";
const envEdits: Edits = [
  [logPretty, part(envTs(3000), logPretty, 'z.url().optional(),\n')],
];

const header = part(serverTs, '#!', '\n');
const appImport = "import app from './app.ts';\n";
const serverEdits: Edits = [
  ['#!/usr/bin/env node\n', header],
  [appImport, part(serverTs, appImport, "'./instrumentation.ts';\n")],
  [
    '    await flushLogs();\n  },\n',
    part(serverTs, '    await flushLogs();\n', '  },\n'),
  ],
];

const harnessCwd = "      cwd: join(import.meta.dirname, '../..'),\n";
const harnessEdits: Edits = [
  [harnessCwd, part(testingServerTs, harnessCwd, '      ],\n')],
];

function loggingEdits(service: string): Edits {
  const today = loggingTs(service);
  const evlogImport =
    "import { FileSink, serverPreset } from '@zukhruf/evlog';\n";
  const config = `// serverPreset() sets the level from the status and redacts secrets.
export const config = defineEvlog({
  extends: serverPreset(),
`;
  return [
    [evlogImport, part(today, evlogImport, "opentelemetry';\n")],
    [
      `${config}  service: '${service}',\n`,
      part(today, 'export const service', `${config}  service,\n`),
    ],
    [
      '  plugins: file === undefined ? [] : [file.plugin()],\n',
      part(today, '  plugins: ', '\n'),
    ],
  ];
}

/**
 * An image with no NODE_NO_WARNINGS holds a server whose logging.ts logs no
 * warning of Node, so it does not get that variable: the warnings would be lost.
 */
function dockerfileEdits(
  dockerfile: string,
  [startBefore, start]: readonly [before: string, after: string],
): Edits {
  const before = `${silencedWarnings.comment}\n${silencedWarnings.instruction}\n`;
  if (dockerfile.includes(before) || dockerfile.includes(jsonOnlyLines))
    return [
      [before, jsonOnlyLines],
      [startBefore, start],
    ];
  return [
    [startBefore, `ENV OTEL_LOG_LEVEL=${jsonOnlyEnv.OTEL_LOG_LEVEL}\n${start}`],
  ];
}

/**
 * #9833: node-app writes src/instrumentation.ts, which starts the OpenTelemetry
 * SDK when OTEL_EXPORTER_OTLP_ENDPOINT is set, and Node loads it and env.ts
 * before the server (ADR 0042). A backend that node-app wrote before gets all
 * of it or nothing (ADR 0017 decision 5): with half of it, the server starts
 * and checks no setting or traces no library, and no error says so. A file that
 * has the new text already counts as moved, because
 * move-backends-to-zukhruf-evlog writes today's logging.ts. A test harness that
 * lost its text holds nothing back: it is a next step.
 */
export default async function startBackendsWithOpentelemetry(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps = nodeAppRoots(tree)
    .flatMap((root) => moveBackend(tree, root))
    .map((step) => `${name}: ${step}`);
  await formatFiles(tree);
  return { nextSteps };
}

function moveBackend(tree: Tree, root: string): string[] {
  const path = (file: string) => joinPathFragments(root, file);
  const read = (file: string) => tree.read(path(file), 'utf-8') ?? '';
  if (read('src/server.ts').startsWith(header)) return [];
  if (tree.exists(path('src/instrumentation.ts')))
    return [
      `${path('src/instrumentation.ts')} is your own, so ${root} stays as it is. node-app writes this file now: compare the two, and the start command, with ${adr}`,
    ];

  const manifest = readJson<Manifest>(tree, path('package.json'));
  const service = /^(?: {2}service: |export const service = )'([^']*)'/m.exec(
    read('src/logging.ts'),
  )?.[1];
  const starts: readonly [before: string, after: string] =
    manifest.nx?.targets?.build?.executor === esbuild.executor
      ? [
          startCommand(['--enable-source-maps', `${root}/dist/server.js`]),
          bundleStart(root),
        ]
      : [startCommand([`${root}/src/server.ts`]), sourceStart(root)];
  const files = [
    {
      file: 'src/server.ts',
      edits: serverEdits,
      needs: `the first line ${header.trimEnd()}, and await shutdownTelemetry() of src/instrumentation.ts after await flushLogs() in onSignal`,
    },
    {
      file: 'src/app.ts',
      edits: appEdits,
      needs:
        'httpInstrumentationMiddleware() of @hono/otel between contextStorage() and requestLogging(config)',
    },
    {
      file: 'src/logging.ts',
      edits: service === undefined ? undefined : loggingEdits(service),
      needs:
        'an exported service, and traceContext() of @zukhruf/evlog/opentelemetry first in plugins',
    },
    {
      file: 'src/env.ts',
      edits: envEdits,
      needs: 'OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional()',
    },
    {
      file: 'Dockerfile',
      edits: dockerfileEdits(read('Dockerfile'), starts),
      needs: `the last line ${starts[1]}`,
    },
  ].filter(({ file }) => file !== 'Dockerfile' || tree.exists(path(file)));

  const rewrites = new Map<string, string>();
  const byHand: string[] = [];
  for (const { file, edits, needs } of files) {
    const edited = edits && edit(read(file), edits);
    if (edited === undefined)
      byHand.push(
        `${path(file)} lost the lines node-app wrote. It needs ${needs}`,
      );
    else rewrites.set(path(file), edited);
  }
  const startup = read('src/startup.ts').replace("import './env.ts';\n\n", '');
  if (startup.includes('./env.ts'))
    byHand.push(
      `${path('src/startup.ts')} lost the lines node-app wrote. It needs no import of ./env.ts, which the start command loads`,
    );
  else rewrites.set(path('src/startup.ts'), startup);
  byHand.push(
    ...targetsByHand(root, manifest).map(
      (target) => `${path('package.json')} has ${target}`,
    ),
  );
  if (byHand.length > 0)
    return [
      ...byHand,
      `${root} stays as it is, because each part needs the others. By hand: write ${path('src/instrumentation.ts')}, add ${Object.keys(packages).join(', ')}, and start the server with node ${preloadFlags} src/server.ts in the first line of src/server.ts, the CMD of the Dockerfile and src/testing/server.ts, as a new node-app has them: ${adr}`,
    ];

  for (const [file, content] of rewrites) tree.write(file, content);
  tree.write(path('src/instrumentation.ts'), instrumentationTs);
  completeManifests(tree, root, manifest);
  for (const file of ['.env.example', '.env'])
    addTracingEntry(tree, path(file));
  return [
    `${root} starts OpenTelemetry when OTEL_EXPORTER_OTLP_ENDPOINT is set. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`,
    ...moveHarness(tree, path('src/testing/server.ts')),
  ];
}

/** The source with each edit made, or undefined when one does not fit. */
function edit(source: string, edits: Edits): string | undefined {
  let edited = source;
  for (const [before, after] of edits) {
    if (edited.includes(after)) continue;
    if (edited.split(before).length !== 2) return undefined;
    // An import of the same module by hand would bind a name twice.
    const added = importedModules(after).filter(
      (module) => !before.includes(module),
    );
    if (added.some((module) => source.includes(module))) return undefined;
    edited = edited.replace(before, () => after);
  }
  return edited;
}

/** Each module that the text imports, in its quotes. */
function importedModules(text: string): string[] {
  return text.match(/(?<= from )'[^']+'(?=;$)/gm) ?? [];
}

/** Each target of the backend that is not the one node-app wrote, with what it needs. */
function targetsByHand(root: string, { nx }: Manifest): string[] {
  const { build, serve } = nx?.targets ?? {};
  const isKnownBuild =
    build?.executor === none.executor ||
    (build?.executor === esbuild.executor &&
      isDeepStrictEqual(withPreloads(root, build), buildTarget(root).options));
  const command = serve?.command ?? serve?.executor ?? serve?.options?.command;
  return [
    ...(isKnownBuild
      ? []
      : [
          'a build target that node-app did not write. A bundle needs src/env.ts and src/instrumentation.ts in additionalEntryPoints, and splitting: true in esbuildOptions',
        ]),
    ...(command === undefined
      ? []
      : [`a serve target with its own command. It needs ${preloadFlags}`]),
  ];
}

/** The options of the build target with the entries of today. An option that is there stays. */
function withPreloads(root: string, { options }: BuildTarget): object {
  const { additionalEntryPoints } = buildTarget(root).options;
  return {
    additionalEntryPoints,
    ...options,
    esbuildOptions: { splitting: true, ...options?.esbuildOptions },
  };
}

function completeManifests(tree: Tree, root: string, manifest: Manifest): void {
  updateJsonIfChanged(
    tree,
    joinPathFragments(root, 'package.json'),
    manifest,
    (own) => {
      own.dependencies = addMissingKeys(own.dependencies, packages);
      const targets = { ...own.nx?.targets };
      if (targets.build?.executor === esbuild.executor)
        targets.build.options = buildTarget(root).options;
      targets.serve = {
        ...targets.serve,
        options: {
          ...targets.serve?.options,
          env: addMissingKeys(targets.serve?.options?.env, {
            OTEL_LOG_LEVEL: jsonOnlyEnv.OTEL_LOG_LEVEL,
          }),
        },
      };
      own.nx = { ...own.nx, targets };
    },
  );
  updateJsonIfChanged(
    tree,
    'package.json',
    readJson<{ allowScripts?: Record<string, boolean> }>(tree, 'package.json'),
    (own) => {
      own.allowScripts = addMissingKeys(own.allowScripts, {
        protobufjs: false,
      });
    },
  );
}

const tracingEntry = part(
  envExample(3000, 'backend'),
  '# The OTLP collector',
  'OTEL_EXPORTER_OTLP_HEADERS=\n',
);

/** Adds the commented variables below LOG_PRETTY, where node-app writes them, or last. */
function addTracingEntry(tree: Tree, path: string): void {
  const content = tree.read(path, 'utf-8');
  if (content === null || content.includes('OTEL_EXPORTER_OTLP_ENDPOINT'))
    return;
  const logPrettyLine = /^LOG_PRETTY=.*\n/m;
  const separator = content === '' || content.endsWith('\n') ? '' : '\n';
  tree.write(
    path,
    logPrettyLine.test(content)
      ? content.replace(logPrettyLine, (line) => line + tracingEntry)
      : `${content}${separator}${tracingEntry}`,
  );
}

/** Gives the test harness the start command, or returns the next step of one that lost its text. */
function moveHarness(tree: Tree, path: string): string[] {
  const harness = tree.read(path, 'utf-8');
  if (harness === null) return [];
  const edited = edit(harness, harnessEdits);
  if (edited === undefined)
    return [
      `${path} lost the lines node-app wrote. Start the server of the tests with node ${preloadFlags}: without them, no test checks its environment`,
    ];
  tree.write(path, edited);
  return [];
}
