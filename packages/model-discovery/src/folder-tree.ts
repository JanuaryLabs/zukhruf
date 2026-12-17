import { opendir, readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, matchesGlob } from 'node:path';

import { isErrno } from '@zukhruf/fs';

import type { Part } from './finding.ts';
import { type FolderProblem, folderProblem } from './folder-problem.ts';

/** The files and Core ML folders under one folder that may be models, with what grouping needs to know. */
export interface FolderTree {
  readonly candidates: readonly string[];
  /** Folders that hold a `config.json` file. */
  readonly configured: ReadonlySet<string>;
  /** Folders that hold only folders, as an org folder of a hub cache. */
  readonly onlyFolders: ReadonlySet<string>;
  readonly problems: readonly FolderProblem[];
}

/** A group of parts that one store names as one model. */
export interface Group {
  readonly id: string;
  readonly parts: readonly [Part, ...Part[]];
}

/** Extensions that make a file a candidate at any size (today's `formats/*.ts`). */
const modelExtensions = new Set([
  '.gguf',
  '.ggml',
  '.safetensors',
  '.onnx',
  '.ort',
  '.onnx_data',
  '.onnx.data',
  '.pt',
  '.pth',
  '.ckpt',
  '.tflite',
  '.h5',
  '.hdf5',
  '.keras',
  '.mlmodel',
]);

/** Extensions that a model shares with other data: such a file, or one with none, is a candidate from 1 MiB. */
const ambiguousExtensions = new Set(['.bin', '.dat', '.model', '.weights']);

const ambiguousLeastBytes = 1024 * 1024;

/** A Core ML model that is a folder: a part of its own, never walked into. */
const coremlFolders = new Set(['.mlmodelc', '.mlpackage']);

const onnxExternalDataSuffixes = ['.onnx_data', '.onnx.data'];

const shardName = /^(?<prefix>.+)-\d{5}-of-\d{5}\.[^.]+$/;

/** Whether the name ends in a model extension: the last one (`.gguf`) or the last two (`.onnx.data`). */
function hasModelExtension(name: string): boolean {
  const last = extname(name);
  const lastTwo = extname(name.slice(0, name.length - last.length)) + last;
  return (
    modelExtensions.has(last.toLowerCase()) ||
    modelExtensions.has(lastTwo.toLowerCase())
  );
}

/** Whether the name alone can make a file a candidate, so its size is worth a stat. */
function candidateName(name: string): boolean {
  const extension = extname(name).toLowerCase();
  return (
    extension === '' ||
    hasModelExtension(name) ||
    ambiguousExtensions.has(extension)
  );
}

/**
 * Reads `root` at any depth in this process, breadth first, and keeps the
 * files that may be models (today's `walk.ts` candidates): a model extension
 * at any size, else no extension or an ambiguous one from 1 MiB. A link is
 * judged by its target and never walked into. A root that is not there gives
 * an empty tree; a folder that refuses its read is a problem, and the walk
 * goes on.
 */
export async function readTree(
  root: string,
  discoverer: string,
  signal: AbortSignal,
): Promise<FolderTree> {
  const candidates: string[] = [];
  const configured = new Set<string>();
  const onlyFolders = new Set<string>();
  const problems: FolderProblem[] = [];
  const queue = [root];
  for (
    let folder = queue.shift();
    folder !== undefined;
    folder = queue.shift()
  ) {
    signal.throwIfAborted();
    let holdsOnlyFolders = true;
    try {
      for await (const entry of await opendir(folder)) {
        const path = join(folder, entry.name);
        const hidden = entry.name.startsWith('.');
        if (entry.isDirectory()) {
          if (coremlFolders.has(extname(entry.name).toLowerCase()))
            candidates.push(path);
          else if (entry.name !== '.git') queue.push(path);
          continue;
        }
        if (!hidden) holdsOnlyFolders = false;
        if (entry.name === 'config.json' && entry.isFile())
          configured.add(folder);
        if (!(entry.isFile() || entry.isSymbolicLink())) continue;
        if (!candidateName(entry.name)) continue;
        if (await isCandidate(path, entry.name)) candidates.push(path);
      }
      if (holdsOnlyFolders) onlyFolders.add(folder);
    } catch (error) {
      const problem = folderProblem(error, discoverer, folder);
      if (problem !== undefined) problems.push(problem);
    }
  }
  // A listing's order is the file system's; the tree's is the same everywhere.
  return {
    candidates: candidates.toSorted(),
    configured,
    onlyFolders,
    problems,
  };
}

/** The paths that a glob matches under its root, and the folders that refused their read. */
export interface GlobMatches {
  readonly matches: readonly string[];
  readonly problems: readonly FolderProblem[];
}

/**
 * The paths under `root` that `pattern` matches, one `/` segment at a time,
 * by name (`*` matches no name that starts with `.`), sorted. Each folder that
 * a wildcard segment reads goes through `folderProblem`: a folder that is not
 * there gives no match, and one that refuses its read is a problem, where
 * `fs.glob` gives nothing for both. A literal segment is joined unread, so
 * a match may not be there.
 */
export async function readGlob(
  root: string,
  pattern: string,
  discoverer: string,
  signal: AbortSignal,
): Promise<GlobMatches> {
  let paths = [root];
  const problems: FolderProblem[] = [];
  for (const segment of pattern.split('/')) {
    if (!/[*?[{]/.test(segment)) {
      paths = paths.map((path) => join(path, segment));
      continue;
    }
    const next: string[] = [];
    for (const folder of paths) {
      signal.throwIfAborted();
      try {
        for (const name of await readdir(folder))
          if (matchesGlob(name, segment)) next.push(join(folder, name));
      } catch (error) {
        const problem = folderProblem(error, discoverer, folder);
        if (problem !== undefined) problems.push(problem);
      }
    }
    paths = next;
  }
  return { matches: paths.toSorted(), problems };
}

/** Whether the file at `path`, a link followed, is a candidate by its name and size. */
async function isCandidate(path: string, name: string): Promise<boolean> {
  let stats;
  try {
    stats = await stat(path);
  } catch (error) {
    // A link that leads nowhere, in a loop, or past a folder that refuses.
    if (
      ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].some((code) =>
        isErrno(error, code),
      )
    )
      return false;
    throw error;
  }
  if (!stats.isFile()) return false;
  // A dataless File Provider file (iCloud evicted it) is not read, so the
  // inventory's read of its head does not download it (`dataless` of today's `walk.ts`).
  if (process.platform === 'darwin' && stats.blocks === 0 && stats.size > 0)
    return false;
  if (hasModelExtension(name)) return true;
  return stats.size >= ambiguousLeastBytes;
}

/** `org--repo`, as Hugging Face names a repo's folder, back to `org/repo`. */
export function repoId(folderName: string): string {
  return folderName.replace('--', '/');
}

function isOnnxExternalData(name: string): boolean {
  return (
    !name.startsWith('._') &&
    onnxExternalDataSuffixes.some((suffix) => name.endsWith(suffix))
  );
}

/** The graph whose tensors an external-data file holds: `model.onnx_data` and `model.onnx.data` → `model.onnx`. */
function onnxGraphName(externalData: string): string {
  const suffix = onnxExternalDataSuffixes.find((each) =>
    externalData.endsWith(each),
  );
  return suffix === undefined
    ? externalData
    : `${externalData.slice(0, -suffix.length)}.onnx`;
}

function parts(paths: readonly string[]): readonly [Part, ...Part[]] {
  const [first, ...rest] = paths.map((path): Part => ({ path, role: 'model' }));
  if (first === undefined) throw new RangeError('A group has no part');
  return [first, ...rest];
}

function add<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values === undefined) map.set(key, [value]);
  else values.push(value);
}

/**
 * The models of a tree, as today's `layouts/model-folder.ts` and
 * `layouts/single-file.ts` group them: a folder with `config.json` is one
 * model of the files in it and in its direct subfolders; a set of shards
 * `*-00001-of-0000N.*` is one model; each other file is a model of its own,
 * and an ONNX external-data file joins its graph.
 */
export function groupTree(tree: FolderTree): Group[] {
  const byConfig = new Map<string, string[]>();
  const byShards = new Map<string, Map<string, string[]>>();
  const single: string[] = [];
  for (const path of tree.candidates) {
    const folder = dirname(path);
    const config = configFolder(folder, tree);
    if (config !== undefined) {
      add(byConfig, config, path);
      continue;
    }
    const prefix = shardName.exec(basename(path))?.groups?.['prefix'];
    if (prefix === undefined) {
      single.push(path);
      continue;
    }
    const sets = byShards.get(folder) ?? new Map<string, string[]>();
    add(sets, prefix, path);
    byShards.set(folder, sets);
  }

  const groups: Group[] = [];
  for (const [folder, paths] of byConfig)
    groups.push({ id: folderId(folder, paths, tree), parts: parts(paths) });
  for (const [folder, sets] of byShards) {
    for (const [prefix, paths] of sets) {
      const id = sets.size === 1 ? repoId(basename(folder)) : prefix;
      groups.push({ id, parts: parts(paths) });
    }
  }
  groups.push(...singleFiles(single));
  return groups;
}

/** The folder with `config.json` that owns files in `folder`: itself, else its parent. */
function configFolder(folder: string, tree: FolderTree): string | undefined {
  if (tree.configured.has(folder)) return folder;
  const parent = dirname(folder);
  return tree.configured.has(parent) ? parent : undefined;
}

/**
 * The id of a model folder: `org--repo` as the hub names a repo's folder, or
 * `<org>/<repo>` for a folder whose files lie in subfolders and whose parent
 * holds only folders (transformers.js keeps `onnx/` under `<org>/<repo>`),
 * else the folder's name.
 */
function folderId(
  folder: string,
  paths: readonly string[],
  tree: FolderTree,
): string {
  const name = basename(folder);
  const nested = paths.some((path) => dirname(path) !== folder);
  if (name.includes('--') || !nested) return repoId(name);
  const parent = dirname(folder);
  return tree.onlyFolders.has(parent) ? `${basename(parent)}/${name}` : name;
}

/** Each file is a model named after it; an ONNX external-data file joins the graph of its stem, else the only graph of its folder. */
function singleFiles(paths: readonly string[]): Group[] {
  const graphs = paths.filter((path) => !isOnnxExternalData(basename(path)));
  const joined = new Map<string, string[]>(graphs.map((path) => [path, []]));
  for (const data of paths.filter((path) =>
    isOnnxExternalData(basename(path)),
  )) {
    const inFolder = graphs.filter(
      (path) => dirname(path) === dirname(data) && path.endsWith('.onnx'),
    );
    const named = join(dirname(data), onnxGraphName(basename(data)));
    const graph =
      inFolder.find((path) => path === named) ??
      (inFolder.length === 1 ? inFolder[0] : undefined);
    if (graph === undefined) joined.set(data, []);
    else joined.get(graph)?.push(data);
  }
  return [...joined].map(([path, data]) => {
    const name = basename(path);
    return {
      id: name.slice(0, name.length - extname(name).length),
      parts: parts([path, ...data]),
    };
  });
}
