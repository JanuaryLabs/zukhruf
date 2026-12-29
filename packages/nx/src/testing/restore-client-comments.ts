import type { Tree } from '@nx/devkit';

import { replaceIn } from './replace-in.ts';

/** Brings app.ts of today's node-app back to the comments that it had before ADR 0047, which name sdk-it. */
export function restoreClientComments(tree: Tree): void {
  replaceIn(tree, 'src/app.ts', [
    [
      '  // requestLogging() reads the request through the context storage.\n',
      '  // requestLogging() and the `output` helpers of @sdk-it/hono/runtime read\n  // the request through the context storage.\n',
    ],
    [
      'Add new modules to this list.\n',
      'Add new modules to this list;\n// sdk-it documents each route that passes `validate` or `openapi` of\n// @sdk-it/hono/runtime.\n',
    ],
  ]);
}
