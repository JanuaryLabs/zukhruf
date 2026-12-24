import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type { Compose } from '@json-types/compose';

import { TemporaryFiles } from '@zukhruf/fs';

/** The folder of an app, with its Compose file and `files` beside it, and a directory for the logs that no build context holds. */
export async function app(
  compose: Compose,
  files: Record<string, string> = {},
) {
  // BuildKit keeps the files of a context by the name of its folder, and takes a file with the size and time of the kept one as unchanged. So two tests with one name could get the files of each other.
  const name = `app-${randomUUID()}`;
  const folder = await new TemporaryFiles().directory('compose-stack-test-', {
    files: Object.fromEntries(
      Object.entries({
        ...files,
        'compose.yaml': JSON.stringify(compose),
      }).map(([file, content]) => [`${name}/${file}`, content]),
    ),
  });
  const path = join(folder.path, name);
  return {
    ...folder,
    path,
    file: join(path, 'compose.yaml'),
    logDirectory: join(folder.path, 'logs'),
  };
}
