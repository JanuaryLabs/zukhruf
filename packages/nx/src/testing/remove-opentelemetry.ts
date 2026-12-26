import assert from 'node:assert/strict';

import { type Tree, updateJson } from '@nx/devkit';

import { generatedFile } from './generator-tree.ts';

const root = 'apps/backend';

export type Bundler = 'esbuild' | 'none';

/**
 * What node-app wrote in 0.8.815, as literals: each text of today, and the one
 * that stood in its place.
 */
const replaced = {
  'src/server.ts': [
    [
      '#!/usr/bin/env -S node --import ./src/env.ts --import ./src/instrumentation.ts\n',
      '#!/usr/bin/env node\n',
    ],
    ["import { shutdownTelemetry } from './instrumentation.ts';\n", ''],
    [
      '    // After the logs: a collector that is down holds this line for seconds.\n    await shutdownTelemetry();\n',
      '',
    ],
  ],
  'src/app.ts': [
    ["import { httpInstrumentationMiddleware } from '@hono/otel';\n", ''],
    ['{ requestLogging, wideEventRoute }', '{ requestLogging }'],
    ["import { except } from 'hono/combine';\n", ''],
    ["import { routePath } from 'hono/route';\n", ''],
    [
      `  // A health probe gets no span.
  except(
    '/api/healthz',
    httpInstrumentationMiddleware({
      getRoute: wideEventRoute,
      // The route stands for the URL, which can hold an id or a token.
      getUrlFull: (c) => new URL(c.req.url).origin,
      spanNameFactory: (c) =>
        \`\${c.req.method} \${wideEventRoute() ?? routePath(c)}\`,
    }),
  ),
`,
      '',
    ],
  ],
  'src/logging.ts': [
    ["import { traceContext } from '@zukhruf/evlog/opentelemetry';\n", ''],
    ["export const service = 'backend';\n\n", ''],
    ['  service,\n', "  service: 'backend',\n"],
    [
      '[traceContext(), ...(file === undefined ? [] : [file.plugin()])]',
      'file === undefined ? [] : [file.plugin()]',
    ],
  ],
  'src/env.ts': [
    [
      `  // The OTLP collector of the spans (unset: no tracing). instrumentation.ts
  // reads it, and so does the OpenTelemetry SDK, which reads each other OTEL_*
  // variable itself.
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
`,
      '',
    ],
  ],
  'src/testing/server.ts': [
    [
      `      nodeOptions: [
        '--import',
        './src/env.ts',
        '--import',
        './src/instrumentation.ts',
      ],
`,
      '',
    ],
  ],
  '.env.example': [
    [
      `# The OTLP collector that gets the spans. Unset sends none.
# OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
# The headers that it asks for, such as its token, as name=value,name=value.
# OTEL_EXPORTER_OTLP_HEADERS=
`,
      '',
    ],
  ],
  Dockerfile: [
    [
      `# Every line of the log is JSON: logging.ts logs each warning of Node, and the
# OpenTelemetry SDK prints a refused batch as JSON at error.
ENV NODE_NO_WARNINGS=1 OTEL_LOG_LEVEL=warn
`,
      `# logging.ts logs each warning as JSON; Node prints no line of its own.
ENV NODE_NO_WARNINGS=1
`,
    ],
  ],
} satisfies Record<string, (readonly [today: string, before: string])[]>;

/** The CMD of the image of each --bundler. */
export const imageCommands: Record<
  Bundler,
  readonly [today: string, before: string]
> = {
  esbuild: [
    'CMD ["node", "--enable-source-maps", "--import", "./apps/backend/dist/env.js", "--import", "./apps/backend/dist/instrumentation.js", "apps/backend/dist/server.js"]',
    'CMD ["node", "--enable-source-maps", "apps/backend/dist/server.js"]',
  ],
  none: [
    'CMD ["node", "--import", "./apps/backend/src/env.ts", "--import", "./apps/backend/src/instrumentation.ts", "apps/backend/src/server.ts"]',
    'CMD ["node", "apps/backend/src/server.ts"]',
  ],
};

/** The parts of the backend's package.json that the OpenTelemetry start changes. */
export interface BackendManifest {
  dependencies: Record<string, string>;
  nx: {
    targets: {
      build: {
        options?: {
          additionalEntryPoints?: string[];
          esbuildOptions: { splitting?: boolean };
        };
      };
      serve: { options: { env: Record<string, string> } };
    };
  };
}

/** Replaces each text in a file of the backend, which must hold it once. */
export function replaceIn(
  tree: Tree,
  file: string,
  edits: readonly (readonly [from: string, to: string])[],
): void {
  const path = `${root}/${file}`;
  let content = generatedFile(tree, path);
  for (const [from, to] of edits) {
    assert.equal(content.split(from).length, 2, `${path} has once: ${from}`);
    content = content.replace(from, () => to);
  }
  tree.write(path, content);
}

/**
 * Brings the backend that today's node-app wrote in `apps/backend` back to the
 * one of 0.8.815, which started no OpenTelemetry: the start of the test of an
 * older migration, whose workspace has none of it. startup.ts keeps today's
 * text, because prisma writes over it only when it is that text.
 */
export function removeOpentelemetry(
  tree: Tree,
  bundler: Bundler = 'esbuild',
): void {
  tree.delete(`${root}/src/instrumentation.ts`);
  for (const [file, edits] of Object.entries(replaced))
    replaceIn(tree, file, edits);
  replaceIn(tree, '.env', replaced['.env.example']);
  replaceIn(tree, 'Dockerfile', [imageCommands[bundler]]);
  updateJson(tree, `${root}/package.json`, (manifest: BackendManifest) => {
    delete manifest.dependencies['@hono/otel'];
    delete manifest.dependencies['@opentelemetry/api'];
    delete manifest.dependencies['@opentelemetry/sdk-node'];
    delete manifest.dependencies['@opentelemetry/semantic-conventions'];
    const { build, serve } = manifest.nx.targets;
    delete serve.options.env['OTEL_LOG_LEVEL'];
    if (build.options !== undefined) {
      delete build.options.additionalEntryPoints;
      delete build.options.esbuildOptions.splitting;
    }
    return manifest;
  });
  updateJson(
    tree,
    'package.json',
    (manifest: { allowScripts: Record<string, boolean> }) => {
      delete manifest.allowScripts['protobufjs'];
      return manifest;
    },
  );
}
