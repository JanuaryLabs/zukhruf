import { open, readdir, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:os';
import { basename, join } from 'node:path';

import { isErrno } from '@zukhruf/fs';

import { sniff } from './formats.ts';
import { ggufHeader } from './gguf-header.ts';
import type { GgufFile, InventoryProblem, OtherFile } from './inventory.ts';

/** What the bytes of one file identity say, before a part gives it a path and a role. */
export type Content =
  | Pick<
      GgufFile,
      'format' | 'architecture' | 'quantization' | 'name' | 'bytes'
    >
  | Pick<OtherFile, 'format' | 'bytes'>;

export type Classified =
  | {
      readonly kind: 'model';
      readonly realPath: string;
      readonly content: Content;
    }
  | { readonly kind: 'no-model' }
  /** It went away between the find and the read. */
  | { readonly kind: 'gone' }
  | { readonly kind: 'problem'; readonly problem: InventoryProblem };

/** The codes of a file that is still there but refuses the read. */
const refusals = ['EACCES', 'EPERM'] as const;

/**
 * Whether the error is `EDEADLK`, which macOS gives for a dataless File
 * Provider item it does not download: libuv has no name for that errno, so it
 * is matched by number (the same function is in `folder-problem.ts`).
 */
function isDeadlock(error: unknown): boolean {
  return (
    Error.isError(error) &&
    'errno' in error &&
    error.errno === -constants.errno.EDEADLK
  );
}

/** The codes of a path that no longer names a file; `ELOOP` is a dangling link loop. */
const absences = ['ENOENT', 'ENOTDIR', 'ELOOP'];

/**
 * What a failed read of `path` means: the file went away, or it refuses the
 * read. Any other error propagates.
 */
export function unreached(
  error: unknown,
  path: string,
): Extract<Classified, { kind: 'gone' | 'problem' }> {
  if (absences.some((code) => isErrno(error, code))) return { kind: 'gone' };
  const code = isDeadlock(error)
    ? 'EDEADLK'
    : refusals.find((each) => isErrno(error, each));
  if (code === undefined) throw error;
  return {
    kind: 'problem',
    problem: { kind: 'file-unreadable', path, code },
  };
}

/** Reads the format of the file at `path` from its first 16 bytes, or a Core ML folder from its name. */
export async function classify(path: string): Promise<Classified> {
  try {
    return await read(path);
  } catch (error) {
    return unreached(error, path);
  }
}

async function read(path: string): Promise<Classified> {
  const name = basename(path);
  const stats = await stat(path, { bigint: true });
  if (stats.isDirectory()) {
    if (sniff(new Uint8Array(0), name) !== 'coreml') {
      return { kind: 'no-model' };
    }
    return {
      kind: 'model',
      realPath: await realpath(path),
      content: { format: 'coreml', bytes: await folderBytes(path) },
    };
  }
  // A FIFO, a socket or a device is no model, and the open of a FIFO with no
  // writer never returns.
  if (!stats.isFile()) return { kind: 'no-model' };
  // A dataless File Provider file (iCloud evicted it): a read would download
  // it, so it is not read (`dataless` of today's `walk.ts`).
  if (process.platform === 'darwin' && stats.blocks === 0n && stats.size > 0n) {
    return {
      kind: 'problem',
      problem: { kind: 'file-unreadable', path, code: 'EDEADLK' },
    };
  }
  const format = sniff(await head(path), name);
  if (format === undefined) return { kind: 'no-model' };
  const realPath = await realpath(path);
  const bytes = Number(stats.size);
  if (format !== 'gguf') {
    return { kind: 'model', realPath, content: { format, bytes } };
  }
  const header = await ggufHeader(path);
  if (header.kind === 'unparsed') {
    return {
      kind: 'problem',
      problem: { kind: 'gguf-unparsed', path, message: header.message },
    };
  }
  const { architecture, quantization } = header;
  const title = header.name;
  return {
    kind: 'model',
    realPath,
    content: {
      format,
      bytes,
      architecture,
      ...(quantization === undefined ? {} : { quantization }),
      ...(title === undefined ? {} : { name: title }),
    },
  };
}

/** The first 16 bytes, fewer for a shorter file. */
async function head(path: string): Promise<Uint8Array> {
  await using file = await open(path);
  const bytes = new Uint8Array(16);
  const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
  return bytes.subarray(0, bytesRead);
}

/** The bytes of every file in a folder, at any depth. */
async function folderBytes(path: string): Promise<number> {
  const entries = await readdir(path, { recursive: true, withFileTypes: true });
  let total = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    total += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return total;
}
