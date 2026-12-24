import { createHash, hash } from 'node:crypto';
import { type Stats, createReadStream } from 'node:fs';
import { glob, readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import canonicalize from 'canonicalize';

import { isErrno } from '@zukhruf/fs';

import type { Input, JsonValue, RelativePath } from './stage.ts';

/** The sha256 of a value's canonical JSON (RFC 8785). */
export function canonicalFingerprint(value: unknown): string {
  const json = canonicalize(value);
  if (json === undefined)
    throw new TypeError(`A value of type ${typeof value} has no JSON`);
  return `sha256:${hash('sha256', json)}`;
}

/** The fingerprint of a definition: sha256 of its canonical JSON (RFC 8785). */
export function definitionFingerprint(definition: JsonValue): string {
  return canonicalFingerprint(definition);
}

export function fileFingerprint(path: string): Promise<string> {
  return streamFingerprint(createReadStream(path));
}

export async function streamFingerprint(bytes: Readable): Promise<string> {
  const sha256 = createHash('sha256');
  await pipeline(bytes, sha256);
  return `sha256:${sha256.digest('hex')}`;
}

/** Whether a file is at the path. */
export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (isAbsent(error)) return false;
    throw error;
  }
}

/** Whether nothing is at the path: it is missing, or a folder of it is a file now. */
export function isAbsent(error: unknown): boolean {
  return isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR');
}

/** Each file of the inputs, by its path under the root, with its sha256. */
export async function inputFingerprints(
  root: string,
  inputs: readonly Input[],
): Promise<Map<RelativePath, string>> {
  const files = new Set<string>();
  for (const input of inputs) {
    if (typeof input === 'string') {
      for (const file of await filesAt(root, input)) files.add(file);
      continue;
    }
    for await (const entry of glob(input.glob, {
      cwd: root,
      exclude: [...(input.exclude ?? [])],
      withFileTypes: true,
    }))
      if (entry.isFile())
        files.add(
          posixPath(relative(root, join(entry.parentPath, entry.name))),
        );
  }
  return fingerprintsOf(root, files);
}

/** Each file of the outputs, by its path under the root, with its sha256. */
export async function outputFingerprints(
  root: string,
  outputs: readonly RelativePath[],
): Promise<Map<RelativePath, string>> {
  const files = new Set<string>();
  for (const output of outputs)
    for (const file of await filesAt(root, output)) files.add(file);
  return fingerprintsOf(root, files);
}

// The file at a path, or every file under a folder; none when it is missing.
async function filesAt(
  root: string,
  path: RelativePath,
): Promise<RelativePath[]> {
  const absolute = join(root, path);
  let stats: Stats;
  try {
    stats = await stat(absolute);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return [];
    throw error;
  }
  if (stats.isFile()) return [posixPath(relative(root, absolute))];
  if (!stats.isDirectory()) return [];
  const entries = await readdir(absolute, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      posixPath(relative(root, join(entry.parentPath, entry.name))),
    );
}

async function fingerprintsOf(
  root: string,
  files: ReadonlySet<RelativePath>,
): Promise<Map<RelativePath, string>> {
  const fingerprints = new Map<RelativePath, string>();
  for (const file of [...files].sort())
    fingerprints.set(file, await fileFingerprint(join(root, file)));
  return fingerprints;
}

export function posixPath(path: string): RelativePath {
  return path.split(sep).join('/');
}
