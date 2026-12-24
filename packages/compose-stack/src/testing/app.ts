import { join } from 'node:path';

import type { Compose } from '@json-types/compose';

import { TemporaryFiles } from '@zukhruf/fs';

/** The folder of an app, with its Compose file and `files` beside it, and a directory for the logs that no build context holds. */
export async function app(
  compose: Compose,
  files: Record<string, string> = {},
) {
  const folder = await new TemporaryFiles().directory('compose-stack-test-', {
    files: Object.fromEntries(
      Object.entries({
        ...files,
        'compose.yaml': JSON.stringify(compose),
      }).map(([name, content]) => [`app/${name}`, content]),
    ),
  });
  const path = join(folder.path, 'app');
  return {
    ...folder,
    path,
    file: join(path, 'compose.yaml'),
    logDirectory: join(folder.path, 'logs'),
  };
}
