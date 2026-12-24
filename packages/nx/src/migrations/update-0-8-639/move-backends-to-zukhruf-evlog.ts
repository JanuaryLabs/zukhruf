import {
  type Tree,
  formatFiles,
  joinPathFragments,
  readJson,
} from '@nx/devkit';

import { deploymentEnvironmentEntry } from '../../generators/node-app/source/env-example.ts';
import { loggingTs } from '../../generators/node-app/source/logging.ts';
import { uiRouteTs } from '../../generators/pair/files.ts';
import { zukhrufVersion } from '../../generators/versions.ts';
import {
  projectRootsWith,
  sourceFiles,
  updateJsonIfChanged,
} from '../workspace.ts';
import {
  answeringRouteImport,
  answeringRouteStep,
} from './move-backends-to-hono-5.ts';
import { loggingTsBefore, uiRouteTsBefore } from './written-before-evlog.ts';

const name = 'move-backends-to-zukhruf-evlog';

/** The exports of the logging.ts that node-app wrote, which the new one has not. */
const removedExports = [
  'logError',
  'evlogMiddlewareOptions',
  'evlogRequestContext',
];

/** The route step of logging.ts for Hono 4, which move-backends-to-hono-5 replaces. */
const hono4Import = "import { routePath } from 'hono/route';";
const hono4Step = `    // routePath() with the default index reads the handler that answered; an
    // explicit -1 would pick the last *matched* route (a catch-all).
    const matchedPath = routePath(context);
    if (matchedPath) {
      requestLogger?.set({ route: matchedPath });
    }
`;

/**
 * The edits of a file that node-app wrote, each the text it wrote and the
 * text it writes now. auth, pair and prisma add lines to app.ts, env.ts and
 * server.ts, but none of these.
 */
type Edits = readonly (readonly [before: string, after: string])[];

const appEdits: Edits = [
  [
    "import { evlog } from 'evlog/hono';\n",
    "import { requestLogging } from '@zukhruf/evlog/hono';\n",
  ],
  [
    "import { evlogMiddlewareOptions, evlogRequestContext } from './logging.ts';",
    "import { config } from './logging.ts';",
  ],
  [
    'app.use(\n  evlog(evlogMiddlewareOptions),\n  evlogRequestContext(),\n',
    'app.use(\n  // requestLogging() and the `output` helpers of @sdk-it/hono/runtime read\n  // the request through the context storage.\n  contextStorage(),\n  requestLogging(config),\n',
  ],
  [
    "  }),\n  // Required by @sdk-it/hono/runtime's `output` helpers.\n  contextStorage(),\n);",
    '  }),\n);',
  ],
  [
    '// The evlog middleware logs the error that reaches here, its cause included,\n// and logging.ts sets the level from the status.',
    '// requestLogging() logs the error that reaches here, its cause included, and\n// sets the level from the status.',
  ],
];

const envEdits: Edits = [
  [
    "import { logError } from './logging.ts';",
    "import { flushLogs, log } from './logging.ts';",
  ],
  [
    `  // logging.ts reads these two before this check runs. The folder of the log
  // files (unset: no file), and \`true\` for readable logs (unset: JSON lines).
  LOG_DIR:`,
    `  // logging.ts reads these three, and BUILD_SHA, before this check runs. The
  // environment on each log event, which evlog would otherwise take from the
  // Node environment, production in every setup (ADR 0016). The folder of the
  // log files (unset: no file), and \`true\` for readable logs (unset: JSON
  // lines).
  DEPLOYMENT_ENVIRONMENT: z.enum(['local', 'test', 'production']),
  LOG_DIR:`,
  ],
  [
    `  logError(
    {
      event: 'environment.validation.failed',
      message:
        'Please check that all required environment variables are correctly set.',
    },
    parsed.error,
  );
  process.exit(1);`,
    `  log.error({
    event: 'environment.validation.failed',
    message:
      'Please check that all required environment variables are correctly set.',
    error: parsed.error,
  });
  await flushLogs();
  process.exit(1);`,
  ],
];

const serverEdits: Edits = [
  ["import { log } from 'evlog';\n", ''],
  [
    "import { flushLogs, logError } from './logging.ts';",
    "import { flushLogs, log } from './logging.ts';",
  ],
  [
    "logError({ event: 'server.uncaught-exception' }, error);",
    "log.error({ event: 'server.uncaught-exception', error });",
  ],
  [
    "logError({ event: 'server.unhandled-rejection' }, reason);",
    "log.error({ event: 'server.unhandled-rejection', error: reason });",
  ],
];

/**
 * #6701: node-app's logging.ts imports @zukhruf/evlog, whose serverPreset()
 * sets the level from the status and redacts, and whose requestLogging()
 * stamps the request id and the route, in place of the copy it wrote. In each
 * backend that node-app wrote (a project with sdk-it.config.ts), logging.ts,
 * app.ts, env.ts, server.ts and the ui.route.ts of pair get what the
 * generators write now, the package.json gets @zukhruf/evlog, and .env.example
 * and .env get DEPLOYMENT_ENVIRONMENT, which env.ts now requires. A file that
 * lost the shape a generator wrote, or another module that imports an export
 * that logging.ts loses, leaves the whole backend as it is, each file a next
 * step
 * (ADR 0017 decision 5).
 */
export default async function moveBackendsToZukhrufEvlog(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps = projectRootsWith(tree, 'sdk-it.config.ts').flatMap((root) =>
    moveBackend(tree, root),
  );
  await formatFiles(tree);
  return { nextSteps };
}

/** Moves one backend onto @zukhruf/evlog, and returns its next steps. */
function moveBackend(tree: Tree, root: string): string[] {
  const path = (file: string) => joinPathFragments(root, file);
  const logging = tree.read(path('src/logging.ts'), 'utf-8');
  if (logging === null || logging.includes("from '@zukhruf/evlog'")) return [];

  const rewrites = new Map<string, string>();
  const byHand: string[] = [];
  const service = /^ {2}service: '([^']*)',$/m.exec(logging)?.[1];
  if (service !== undefined && loggingVariants(service).includes(logging)) {
    rewrites.set(path('src/logging.ts'), loggingTs(service));
  } else {
    byHand.push(
      `${path('src/logging.ts')} is not the logging.ts node-app wrote`,
    );
  }
  for (const [file, edits] of [
    ['src/app.ts', appEdits],
    ['src/env.ts', envEdits],
    ['src/server.ts', serverEdits],
  ] as const) {
    const edited = edit(tree.read(path(file), 'utf-8') ?? '', edits);
    if (edited === undefined) {
      byHand.push(`${path(file)} lost the lines node-app wrote`);
    } else {
      rewrites.set(path(file), edited);
    }
  }
  const uiRoute = tree.read(path('src/routes/ui.route.ts'), 'utf-8');
  if (uiRoute === uiRouteTsBefore) {
    rewrites.set(path('src/routes/ui.route.ts'), uiRouteTs);
  }
  // A file of node-app that lost its lines is a next step above, as one.
  const nodeAppFiles = [
    'src/logging.ts',
    'src/app.ts',
    'src/env.ts',
    'src/server.ts',
  ].map(path);
  for (const file of sourceFiles(tree, path('src'))) {
    if (rewrites.has(file) || nodeAppFiles.includes(file)) continue;
    for (const line of importsOfRemovedExports(
      tree.read(file, 'utf-8') ?? '',
    )) {
      byHand.push(
        `${file}:${line} imports an export that logging.ts of @zukhruf/evlog has not`,
      );
    }
  }

  if (byHand.length > 0)
    return [
      ...byHand.map((reason) => `${name}: ${reason}`),
      `${name}: ${root} stays on its own evlog setup; move it to @zukhruf/evlog by hand, as node-app writes it now`,
    ];
  for (const [file, content] of rewrites) tree.write(file, content);
  updateJsonIfChanged(
    tree,
    path('package.json'),
    readJson<{ dependencies?: Record<string, string> }>(
      tree,
      path('package.json'),
    ),
    (manifest) => {
      manifest.dependencies = {
        ...manifest.dependencies,
        '@zukhruf/evlog':
          manifest.dependencies?.['@zukhruf/evlog'] ?? zukhrufVersion,
      };
    },
  );
  for (const file of ['.env.example', '.env']) {
    addDeploymentEnvironment(tree, path(file));
  }
  return [`${name}: ${root} imports @zukhruf/evlog`];
}

/**
 * logging.ts as node-app wrote it: for Hono 5, or for Hono 4 when
 * move-backends-to-hono-5 has not run yet (Nx runs the migrations of one
 * version in no set order).
 */
function loggingVariants(service: string): string[] {
  const hono5 = loggingTsBefore(service);
  return [
    hono5,
    hono5
      .replace(answeringRouteImport, hono4Import)
      .replace(answeringRouteStep, hono4Step),
  ];
}

/** The source with each edit made, or undefined when one of its texts is missing. */
function edit(source: string, edits: Edits): string | undefined {
  let edited = source;
  for (const [before, after] of edits) {
    if (!edited.includes(before)) return undefined;
    edited = edited.replace(before, after);
  }
  return edited;
}

/** The line of each import of an export that the new logging.ts has not. */
function importsOfRemovedExports(source: string): number[] {
  const imports = source.matchAll(
    /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'(?:\.\.?\/)+logging(?:\.ts)?'/g,
  );
  const lines: number[] = [];
  for (const match of imports) {
    const names = (match[1] ?? '').split(',').map((entry) => entry.trim());
    if (names.some((entry) => removedExports.includes(entry))) {
      lines.push(source.slice(0, match.index).split('\n').length);
    }
  }
  return lines;
}

function addDeploymentEnvironment(tree: Tree, path: string): void {
  const content = tree.read(path, 'utf-8');
  if (content === null || /^DEPLOYMENT_ENVIRONMENT=/m.test(content)) return;
  const separator = content === '' || content.endsWith('\n') ? '' : '\n';
  tree.write(path, `${content}${separator}${deploymentEnvironmentEntry}`);
}
