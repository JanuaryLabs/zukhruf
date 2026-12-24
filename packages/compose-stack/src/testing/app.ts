import { join } from 'node:path';

import type { Compose } from '@json-types/compose';

import { TemporaryFiles } from '@zukhruf/fs';

/** The folder of an app, with its Compose file and `files` beside it. */
export async function app(
  compose: Compose,
  files: Record<string, string> = {},
) {
  const folder = await new TemporaryFiles().directory('compose-stack-test-', {
    files: { ...files, 'compose.yaml': JSON.stringify(compose) },
  });
  return { ...folder, file: join(folder.path, 'compose.yaml') };
}
