import { createHash } from 'node:crypto';
import { type FileHandle, open, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** One buffer of this size reads every file: a stream for each file took about twice the CPU (#10224). */
const bufferBytes = 1024 * 1024;

/**
 * Go's `dirhash.HashDir(folder, "", dirhash.Hash1)`: every entry under the
 * folder that is not a folder, named with `/` and sorted by its UTF-8 bytes as
 * `slices.Sort` does, gives a line `<sha256 hex>  <name>\n`. The hash is `h1:`
 * and the standard base64 of the sha256 of these lines. A name with a newline
 * is refused, as `Hash1` refuses one. A symbolic link to a folder is not a
 * folder in the listing, so its read rejects with `EISDIR`, as Go's does.
 * A file that changes in place during its read rejects, which `Hash1` does not
 * check: the hash of a mix of old and new bytes names no state of the file.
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
  const buffer = Buffer.allocUnsafeSlow(bufferBytes);
  for (const name of names) {
    const path = join(folder, name);
    const file = createHash('sha256');
    await using handle = await open(path);
    const before = await handle.stat({ bigint: true });
    let bytesRead: number;
    while ((bytesRead = await readInto(handle, path, buffer)) > 0)
      file.update(buffer.subarray(0, bytesRead));
    // Size and write time, as openAsBlob compares; ctime also changes with a chmod or a new hard link.
    const after = await handle.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs)
      throw Object.assign(
        new DOMException(
          `The file '${path}' changed while it was read`,
          'NotReadableError',
        ),
        { path },
      );
    summary.update(`${file.digest('hex')}  ${name}\n`);
  }
  return `h1:${summary.digest('base64')}`;
}

/** Node's error of a read on a handle names no path, so it gets the path here in Node's own form, as Go's `os.File.Read` gives its `PathError`. */
async function readInto(
  handle: FileHandle,
  path: string,
  buffer: Buffer,
): Promise<number> {
  try {
    const { bytesRead } = await handle.read(buffer);
    return bytesRead;
  } catch (error) {
    if (!Error.isError(error)) throw error;
    throw Object.assign(
      new Error(`${error.message} '${path}'`, { cause: error }),
      error,
      { path },
    );
  }
}
