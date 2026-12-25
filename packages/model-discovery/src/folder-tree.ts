import type { Dirent } from 'node:fs';
import { lstat, opendir, readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, matchesGlob } from 'node:path';

import { isErrno, isMissingFileError } from '@zukhruf/fs';

import type { Part } from './finding.ts';
import {
  type ReadProblem,
  type Refusal,
  folderProblem,
  folderRefusal,
  refusalProblem,
} from './folder-problem.ts';

/** The files and Core ML folders under one folder that may be models, with what grouping needs to know. */
export interface FolderTree {
  readonly candidates: readonly string[];
  /** Folders that hold a `config.json` file. */
  readonly configured: ReadonlySet<string>;
  /** Folders that hold only folders, as an org folder of a hub cache. */
  readonly onlyFolders: ReadonlySet<string>;
  readonly problems: readonly ReadProblem[];
}

/** A group of parts that one store names as one model. */
export interface Group {
  readonly id: string;
  readonly parts: readonly [Part, ...Part[]];
}

/** Extensions that make a file a candidate at any size. */
export const modelExtensions: ReadonlySet<string> = new Set([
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
  '.litertlm',
  '.h5',
  '.hdf5',
  '.keras',
  '.mlmodel',
]);

/** Extensions that a model shares with other data: such a file, or one with none, is a candidate from 1 MiB. */
export const ambiguousExtensions: ReadonlySet<string> = new Set([
  '.bin',
  '.dat',
  '.model',
  '.weights',
]);

const ambiguousLeastBytes = 1024 * 1024;

/** A Core ML model that is a folder: a part of its own, never walked into. */
export const coremlFolders: ReadonlySet<string> = new Set([
  '.mlmodelc',
  '.mlpackage',
]);

const onnxExternalDataSuffixes = ['.onnx_data', '.onnx.data'];

const shardName = /^(?<prefix>.+)-\d{5}-of-\d{5}\.[^.]+$/;

/**
 * A graph of a transducer, a speech model that sherpa-onnx loads from three
 * files: `encoder-epoch-99-avg-1.int8.onnx`. `training` is what the three
 * names share. The precision is left out of it, because one model mixes them:
 * its encoder in `int8` runs with its decoder in full.
 */
const transducerGraph =
  /^(?<role>encoder|decoder|joiner)(?<training>.*?)(?:\.(?:int4|int8|fp16))?\.(?:onnx|ort)$/;

const transducerRoles = 3;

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
export function candidateName(name: string): boolean {
  const extension = extname(name).toLowerCase();
  return (
    extension === '' ||
    hasModelExtension(name) ||
    ambiguousExtensions.has(extension)
  );
}

/** What one read of a folder finds. */
export interface FolderListing {
  /** Its subfolders to read next: not `.git`, not a Core ML folder, not a link. */
  readonly folders: readonly string[];
  readonly candidates: readonly string[];
  /** It holds a `config.json` file. */
  readonly configured: boolean;
  /** It holds no entry but folders and hidden entries. */
  readonly onlyFolders: boolean;
  /** Files that may be models by their name and refused the `stat` that tells. */
  readonly unreadable: readonly FileRefusal[];
}

/** A file that refused its `stat`, and why. */
export interface FileRefusal {
  readonly path: string;
  readonly code: Refusal;
}

/** An entry by what it is: a file system that gives no type in its listing (`DT_UNKNOWN`) is asked with `lstat`. */
async function entryKind(
  entry: Dirent,
  path: string,
): Promise<'folder' | 'file' | 'link' | 'other'> {
  if (entry.isDirectory()) return 'folder';
  if (entry.isFile()) return 'file';
  if (entry.isSymbolicLink()) return 'link';
  if (
    entry.isBlockDevice() ||
    entry.isCharacterDevice() ||
    entry.isFIFO() ||
    entry.isSocket()
  )
    return 'other';
  const stats = await lstat(path);
  if (stats.isDirectory()) return 'folder';
  if (stats.isFile()) return 'file';
  return stats.isSymbolicLink() ? 'link' : 'other';
}

/**
 * Reads one folder and keeps the files that may be models (today's `walk.ts`
 * candidates): a model extension at any size, else no extension or an
 * ambiguous one from 1 MiB. A link is judged by its target and never walked
 * into; a Core ML folder is a candidate, never walked into. `progressed` runs
 * after each step that ends one fs call. A failure of the folder's read
 * propagates; an entry that went away since the listing is left out; a file
 * that refuses its `stat` (a folder that lists but does not let the walker
 * through, or a link past one) is `unreadable`, never dropped.
 */
export async function readFolder(
  folder: string,
  progressed: () => void,
): Promise<FolderListing> {
  const folders: string[] = [];
  const candidates: string[] = [];
  let configured = false;
  let onlyFolders = true;
  const unreadable: FileRefusal[] = [];
  for await (const entry of await opendir(folder, { bufferSize: 256 })) {
    progressed();
    const path = join(folder, entry.name);
    let kind;
    try {
      kind = await entryKind(entry, path);
    } catch (error) {
      if (isMissingFileError(error)) continue;
      throw error;
    }
    if (kind === 'folder') {
      if (coremlFolders.has(extname(entry.name).toLowerCase()))
        candidates.push(path);
      else if (entry.name !== '.git') folders.push(path);
      continue;
    }
    if (!entry.name.startsWith('.')) onlyFolders = false;
    if (entry.name === 'config.json' && kind === 'file') configured = true;
    if (kind === 'other' || !candidateName(entry.name)) continue;
    let candidate;
    try {
      candidate = await isCandidate(path, entry.name);
    } catch (error) {
      const refusal = folderRefusal(error);
      if (refusal !== 'absent') unreadable.push({ path, code: refusal });
      continue;
    } finally {
      progressed();
    }
    if (candidate) candidates.push(path);
  }
  return { folders, candidates, configured, onlyFolders, unreadable };
}

/**
 * Reads `root` at any depth in this process, breadth first, with
 * `readFolder`. A root that is not there gives an empty tree; a folder that
 * refuses its read is a problem, and the read goes on.
 */
export async function readTree(
  root: string,
  discoverer: string,
  signal: AbortSignal,
): Promise<FolderTree> {
  const candidates: string[] = [];
  const configured = new Set<string>();
  const onlyFolders = new Set<string>();
  const problems: ReadProblem[] = [];
  const queue = [root];
  for (
    let folder = queue.shift();
    folder !== undefined;
    folder = queue.shift()
  ) {
    signal.throwIfAborted();
    try {
      const listing = await readFolder(folder, () => undefined);
      queue.push(...listing.folders);
      candidates.push(...listing.candidates);
      if (listing.configured) configured.add(folder);
      if (listing.onlyFolders) onlyFolders.add(folder);
      for (const { path, code } of listing.unreadable)
        problems.push(refusalProblem(code, discoverer, path, 'file'));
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
  readonly problems: readonly ReadProblem[];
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
  const problems: ReadProblem[] = [];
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

/**
 * Whether the file at `path`, a link followed, is a candidate by its name and
 * size. A link that leads nowhere or in a loop is none; a `stat` that refuses
 * (`EACCES`, `EPERM`, `EDEADLK`) propagates, for the caller to report.
 */
export async function isCandidate(
  path: string,
  name: string,
): Promise<boolean> {
  let stats;
  try {
    stats = await stat(path, { throwIfNoEntry: false });
  } catch (error) {
    if (isErrno(error, 'ELOOP')) return false;
    throw error;
  }
  if (stats?.isFile() !== true) return false;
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
 * `*-00001-of-0000N.*` is one model; the encoder, decoder and joiner of a
 * transducer are one model; each other file is a model of its own, and an
 * ONNX external-data file joins its graph.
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

/**
 * The transducers among `graphs`, each with its graphs in every precision. A
 * set that lacks one of the three roles is none: sherpa-onnx loads no
 * transducer without all three. The only one of a folder has the folder's
 * name, as a set of shards has; of several, each adds its training to it.
 */
function transducers(
  graphs: readonly string[],
): { readonly id: string; readonly graphs: ReadonlySet<string> }[] {
  return [...Map.groupBy(graphs, (path) => dirname(path))].flatMap(
    ([folder, inFolder]) => {
      const matches = inFolder.flatMap((path) => {
        const groups = transducerGraph.exec(basename(path))?.groups;
        const training = groups?.['training'];
        return training === undefined
          ? []
          : [{ path, role: groups?.['role'], training }];
      });
      const sets = [...Map.groupBy(matches, ({ training }) => training)].filter(
        ([, set]) =>
          new Set(set.map(({ role }) => role)).size === transducerRoles,
      );
      const name = repoId(basename(folder));
      return sets.map(([training, set]) => ({
        id: sets.length === 1 ? name : `${name}${training}`,
        graphs: new Set(set.map(({ path }) => path)),
      }));
    },
  );
}

/** The transducers, then each other file as a model named after it; an ONNX external-data file joins the graph of its stem, else the only graph of its folder. */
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
  const sets = transducers(graphs);
  const groups = sets.map(({ id, graphs: inSet }) => ({
    id,
    parts: parts([...joined].filter(([path]) => inSet.has(path)).flat(2)),
  }));
  for (const [path, data] of joined) {
    if (sets.some(({ graphs: inSet }) => inSet.has(path))) continue;
    const name = basename(path);
    groups.push({
      id: name.slice(0, name.length - extname(name).length),
      parts: parts([path, ...data]),
    });
  }
  return groups;
}
