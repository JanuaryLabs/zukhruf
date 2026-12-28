import { type Tree, joinPathFragments } from '@nx/devkit';
import * as ts from 'typescript';

import { namesIn } from '../stop-backends-with-shutdown/server-source.ts';
import { edit } from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import { migrateBackends, sourceFiles } from '../workspace.ts';
import {
  addressConstants,
  addressOptions,
  namedExport,
  namedImport,
} from './written-before-inline-address.ts';

const name = 'inline-address-and-default-shutdown';

// Frozen: a later change of the templates must not change what this migration writes.
const validatedAddress = `        port: Number(process.env.PORT),
        // HOST is required (env.ts). .env binds 127.0.0.1: the dual-stack
        // wildcard leaves the IPv4 address free for a stray local server to
        // capture proxy traffic. The image binds 0.0.0.0.
        hostname: process.env.HOST,
`;
const defaultImport = "import shutdownTelemetry from './instrumentation.ts';\n";
const defaultExport =
  'export default async function shutdownTelemetry(): Promise<void> {\n';

const readsAddress =
  /\bconst (?:port|hostname)\b[^;=]*=[^;]*\bprocess\.env\.(?:PORT|HOST)\b/;
const importsNamed =
  /\{[^}]*\bshutdownTelemetry\b[^}]*\}\s*from\s*['"][^'"]*\/instrumentation\.ts['"]/;
const exportsNamed = /\bexport (?:async )?function shutdownTelemetry\b/;

/**
 * #11893: src/server.ts gives serve() the variables that env.ts validated,
 * with no constant between, and shutdownTelemetry is the default export of
 * src/instrumentation.ts.
 */
export default async function inlineAddressAndDefaultShutdown(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, name, (root) => [
    ...moveAddress(tree, joinPathFragments(root, 'src/server.ts')),
    ...moveShutdown(tree, root),
  ]);
}

function moveAddress(tree: Tree, path: string): string[] {
  const server = tree.read(path, 'utf-8');
  if (server === null || !readsAddress.test(server)) return [];
  const moved = inlineAddress(path, server);
  if (moved === undefined)
    return [
      `${path} lost the lines node-app wrote, so its port and hostname stay. By hand: give serve() port: Number(process.env.PORT) and hostname: process.env.HOST, and remove the two constants. src/env.ts validates both variables`,
    ];
  tree.write(path, moved);
  return [];
}

/** The server with no constant for its address, or undefined when it has other lines, or reads a constant elsewhere too. */
function inlineAddress(path: string, server: string): string | undefined {
  if (!server.includes(addressOptions)) return undefined;
  const moved = server
    .replace(`\n${addressConstants}`, '')
    .replace(addressOptions, () => validatedAddress);
  const file = ts.createSourceFile(path, moved, ts.ScriptTarget.Latest, true);
  return namesIn(file, ['port', 'hostname']).length === 0 ? moved : undefined;
}

/** Moves the export and each import of it together, or neither: with one alone, the server does not start. */
function moveShutdown(tree: Tree, root: string): string[] {
  const serverPath = joinPathFragments(root, 'src/server.ts');
  const path = joinPathFragments(root, 'src/instrumentation.ts');
  const server = tree.read(serverPath, 'utf-8') ?? '';
  const instrumentation = tree.read(path, 'utf-8');
  if (
    instrumentation === null ||
    (!importsNamed.test(server) && !exportsNamed.test(instrumentation))
  )
    return [];
  const movedServer = edit(server, [[namedImport, defaultImport]]);
  const movedInstrumentation = hasOtherDefault(instrumentation)
    ? undefined
    : edit(instrumentation, [[namedExport, defaultExport]]);
  const others = sourceFiles(tree, joinPathFragments(root, 'src')).filter(
    (file) =>
      file !== serverPath && importsNamed.test(tree.read(file, 'utf-8') ?? ''),
  );
  if (
    movedServer === undefined ||
    movedInstrumentation === undefined ||
    others.length > 0
  ) {
    const own = [
      ...(movedServer === undefined ? [serverPath] : []),
      ...(movedInstrumentation === undefined ? [path] : []),
      ...others,
    ];
    return [
      `${own.join(' and ')} ${own.length === 1 ? 'has' : 'have'} shutdownTelemetry in a line that node-app did not write, so the export of ${path} and its imports stay. By hand: make it the default export, and write import shutdownTelemetry from './instrumentation.ts' in each file that imports it`,
    ];
  }
  tree.write(serverPath, movedServer);
  tree.write(path, movedInstrumentation);
  return [];
}

const hasOtherDefault = (instrumentation: string): boolean =>
  /^export default\b/m.test(instrumentation) &&
  !instrumentation.includes(defaultExport);
