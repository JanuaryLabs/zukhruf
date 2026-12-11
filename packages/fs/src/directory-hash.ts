import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/**
 * Go's `dirhash.HashDir(folder, "", dirhash.Hash1)`: every entry under the
 * folder that is not a folder, named with `/` and sorted by its UTF-8 bytes as
 * `slices.Sort` does, gives a line `<sha256 hex>  <name>\n`. The hash is `h1:`
 * and the standard base64 of the sha256 of these lines. A name with a newline
 * is refused, as `Hash1` refuses one.
 */
export async function hashDirectory(folder: string): Promise<string> {
  const entries = await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  });
  const names = entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) =>
      relative(folder, join(entry.parentPath, entry.name)).split(sep).join('/'),
    )
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const withNewline = names.find((name) => name.includes('\n'));
  if (withNewline !== undefined)
    throw Object.assign(
      new TypeError(
        `The file ${JSON.stringify(withNewline)} of ${folder} has a newline in its name, which Go's dirhash.Hash1 refuses`,
      ),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
  const summary = createHash('sha256');
  for (const name of names) {
    const file = createHash('sha256');
    const content = await openAsBlob(join(folder, name));
    for await (const chunk of content.stream()) file.update(chunk);
    summary.update(`${file.digest('hex')}  ${name}\n`);
  }
  return `h1:${summary.digest('base64')}`;
}
