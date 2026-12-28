import { type Tree, joinPathFragments } from '@nx/devkit';

import {
  addressConstants,
  addressOptions,
  namedExport,
  namedImport,
} from '../migrations/inline-address-and-default-shutdown/written-before-inline-address.ts';
import { nodeAppRoots } from '../migrations/workspace.ts';
import { replaceText } from './replace-in.ts';
import { restoreSpanProcessors } from './restore-span-processors.ts';

const defaultImport = "import shutdownTelemetry from './instrumentation.ts';\n";

/**
 * Brings each backend that today's node-app wrote back to the one of 0.8.867,
 * whose server.ts had a constant for PORT and one for HOST, and imported
 * shutdownTelemetry by name. A backend that has the import by name already
 * stays.
 */
export function restoreAddressConstants(tree: Tree): void {
  restoreSpanProcessors(tree);
  for (const root of nodeAppRoots(tree)) {
    const path = joinPathFragments(root, 'src/server.ts');
    if (tree.read(path, 'utf-8')?.includes(defaultImport) !== true) continue;
    for (const [today, before] of [
      [defaultImport, namedImport],
      ['\ntry {\n', `\n${addressConstants}\ntry {\n`],
      [
        `        port: Number(process.env.PORT),
        // HOST is required (env.ts). .env binds 127.0.0.1: the dual-stack
        // wildcard leaves the IPv4 address free for a stray local server to
        // capture proxy traffic. The image binds 0.0.0.0.
        hostname: process.env.HOST,
`,
        addressOptions,
      ],
    ] as const)
      replaceText(tree, path, today, before);
    replaceText(
      tree,
      joinPathFragments(root, 'src/instrumentation.ts'),
      'export default async function shutdownTelemetry(): Promise<void> {\n',
      namedExport,
    );
  }
}
