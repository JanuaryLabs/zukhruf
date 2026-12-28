import { symlink } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { type Tree, parseJson } from '@nx/devkit';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { changes, generatedFile } from './generator-tree.ts';
import { zukhrufModules } from './workspace.ts';

// The packages that this repo does not install, and the client that `prisma
// generate` writes, with the part of their types that the generated code uses.
const stubs = {
  'stubs/prisma-config.d.ts': `export function env(name: string): string;
export function defineConfig(config: {
  schema: string;
  migrations: { path: string };
  datasource: { url: string | undefined; shadowDatabaseUrl: string | undefined };
}): object;
`,
  'stubs/adapter-pg.d.ts': `export class PrismaPg {
  constructor(options: { connectionString: string });
}
`,
  'stubs/terminus.d.ts': `export function createTerminus(
  server: object,
  options: {
    healthChecks: Record<string, () => Promise<unknown>>;
    onSignal: () => Promise<void>;
    onShutdown: () => Promise<void>;
    useExit0: boolean;
  },
): void;
`,
  'stubs/hono-otel.d.ts': `import type { Context, MiddlewareHandler } from 'hono';

export function httpInstrumentationMiddleware(config: {
  getRoute: (c: Context) => string | undefined;
  getUrlFull: (c: Context) => string | undefined;
  spanNameFactory: (c: Context) => string;
}): MiddlewareHandler;
`,
  'stubs/runtime-node.d.ts': `export class RuntimeNodeInstrumentation {}
`,
  'stubs/sdk-node.d.ts': `export function startNodeSdk(config: {
  resourceAttributes: Record<string, string | undefined>;
  instrumentations: object[];
  logRecordProcessors: object[];
}): { shutdown: () => Promise<void> };
`,
  'packages/db/src/prisma/client.ts': `export declare class PrismaClient {
  constructor(options: { adapter: object });
  $queryRaw(query: TemplateStringsArray): Promise<unknown>;
  $disconnect(): Promise<void>;
}
`,
};

interface LintResult {
  filePath: string;
  messages: { line?: number; ruleId: string | null; message: string }[];
}

/** What ESLint read of a Tree: the path of each file, and each finding as `<path>:<line> <rule> <message>`. */
export interface SourceLint {
  files: string[];
  findings: string[];
}

/**
 * Lints each .ts file of a workspace whose db package is packages/db, with the
 * eslint.config.mjs files that the generators wrote in it, typed rules
 * included. The packages it resolves are the ones that this repo installs.
 */
export async function lintGeneratedSource(
  tree: Tree,
  { signal }: { signal: AbortSignal },
): Promise<SourceLint> {
  const files: Record<string, string> = {};
  for (const [path, content] of changes(tree)) {
    if (content !== undefined) files[path] = content;
  }
  const base = parseJson<{ compilerOptions: object }>(
    generatedFile(tree, 'tsconfig.base.json'),
  );
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files: {
      ...files,
      ...stubs,
      'tsconfig.base.json': JSON.stringify({
        ...base,
        compilerOptions: {
          ...base.compilerOptions,
          customConditions: ['@zukhruf/source'],
          paths: {
            'prisma/config': ['./stubs/prisma-config.d.ts'],
            '@prisma/adapter-pg': ['./stubs/adapter-pg.d.ts'],
            '@godaddy/terminus': ['./stubs/terminus.d.ts'],
            '@hono/otel': ['./stubs/hono-otel.d.ts'],
            '@opentelemetry/instrumentation-runtime-node': [
              './stubs/runtime-node.d.ts',
            ],
            '@opentelemetry/sdk-node': ['./stubs/sdk-node.d.ts'],
            '@acme/db': ['./packages/db/src/index.ts'],
            '@acme/db/testing': ['./packages/db/src/testing.ts'],
          },
        },
      }),
    },
  });
  await symlink(zukhrufModules, join(folder.path, 'node_modules'));

  // A process of its own, because the base config takes the root of typed lint
  // from the working directory.
  const run = await new Command(
    process.execPath,
    [
      '--conditions=@zukhruf/source',
      join(zukhrufModules, 'eslint/bin/eslint.js'),
      '--format=json',
      // Off, because it reads the project graph, which this folder has none of.
      '--rule={"@nx/enforce-module-boundaries":"off"}',
      'apps/**/*.ts',
      'packages/**/*.ts',
    ],
    { cwd: folder.path, env: process.env, clock: globalThis },
  ).run({ signal });
  // ESLint exits 1 when it has findings, and 2 when it could not lint.
  if (run.exitCode !== 0 && run.exitCode !== 1) {
    throw new ExitError('eslint', run);
  }

  const results = parseJson<LintResult[]>(run.stdout);
  return {
    files: results.map(({ filePath }) => relative(folder.path, filePath)),
    findings: results.flatMap(({ filePath, messages }) =>
      messages.map(
        ({ line, ruleId, message }) =>
          `${relative(folder.path, filePath)}:${String(line)} ${String(ruleId)} ${message}`,
      ),
    ),
  };
}
