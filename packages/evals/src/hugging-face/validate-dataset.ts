import { extname } from 'node:path';

import {
  FileNotFoundError,
  type FileSystem,
  glob,
  readFile,
} from '@zukhruf/fs';

import { RefusedDataError } from '../refused-data-error.ts';
import { DatasetCard } from './dataset-card.ts';
import { pathRefusal } from './path-refusal.ts';

/** A reason that a folder is not a Hugging Face dataset whose card names every data file. */
export type DatasetProblem =
  /** The folder has no `README.md`. */
  | { readonly kind: 'missing-card' }
  /** `DatasetCard` refuses the card or the data files of one of its configs, or a path of a split is not relative to the folder. */
  | { readonly kind: 'refused-card'; readonly error: RefusedDataError }
  /** A path of a split matches no file, as `load_dataset` then fails. */
  | {
      readonly kind: 'unmatched-path';
      readonly config: string;
      readonly split: string;
      readonly path: string;
    }
  /** A data file that no split of any config names. */
  | { readonly kind: 'undeclared-file'; readonly path: string };

const CARD = 'README.md';
// The extensions of datasets' packaged builders for tables and text
// (datasets 5.2.0, packaged_modules/__init__.py:95-108): csv, json, parquet,
// arrow and text.
const DATA = new Set([
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.ndjson',
  '.parquet',
  '.geoparquet',
  '.gpq',
  '.arrow',
  '.txt',
]);
// The entries of a project's root that are its code and its manifests.
const PROJECT = /^(?:src|dist|package\.json|project\.json|tsconfig.*\.json)$/;

/**
 * The problems of the dataset in the folder, as the Hub would meet them: the
 * card in `README.md` parses with `DatasetCard`, each path of each split of
 * each config matches a file, and every data file of the folder is matched
 * by a path of some split. A data file is a file whose extension a packaged
 * builder of datasets reads as a table or text; the folder's hidden entries
 * and `__` folders (as datasets ignores them), every `node_modules`, and the
 * project's own `src`, `dist`, `package.json`, `project.json` and
 * `tsconfig*.json` at its root are no data. No problem is the empty list.
 */
export async function validateDataset(
  fileSystem: FileSystem,
): Promise<DatasetProblem[]> {
  let text: string;
  try {
    text = await readFile(fileSystem, CARD, 'utf8');
  } catch (error) {
    if (error instanceof FileNotFoundError) return [{ kind: 'missing-card' }];
    throw error;
  }
  let splits: { config: string; split: string; paths: readonly string[] }[];
  try {
    const card = DatasetCard.parse(CARD, text);
    splits = card.names().flatMap((config) =>
      [...(card.dataFiles(config) ?? [])].map(([split, paths]) => ({
        config,
        split,
        paths,
      })),
    );
  } catch (error) {
    if (error instanceof RefusedDataError)
      return [{ kind: 'refused-card', error }];
    throw error;
  }
  const problems: DatasetProblem[] = [];
  const data = new Set(await dataFiles(fileSystem, '.'));
  const declared = new Set<string>();
  for (const { config, split, paths } of splits)
    for (const path of paths) {
      const error = pathRefusal(CARD, { config, split, path });
      if (error !== undefined) {
        problems.push({ kind: 'refused-card', error });
        continue;
      }
      // glob matches folders too, as Go's fs.Glob does; datasets loads files only.
      const found = (await glob(fileSystem, path)).filter((each) =>
        data.has(each),
      );
      if (found.length === 0)
        problems.push({ kind: 'unmatched-path', config, split, path });
      for (const each of found) declared.add(each);
    }
  for (const path of data)
    if (!declared.has(path)) problems.push({ kind: 'undeclared-file', path });
  return problems;
}

async function dataFiles(
  fileSystem: FileSystem,
  folder: string,
): Promise<string[]> {
  const found = await Promise.all(
    (await fileSystem.readDir(folder)).map(async ({ name, isDirectory }) => {
      const path = folder === '.' ? name : `${folder}/${name}`;
      if (
        name.startsWith('.') ||
        name.startsWith('__') ||
        name === 'node_modules' ||
        (folder === '.' && PROJECT.test(name))
      )
        return [];
      if (isDirectory) return dataFiles(fileSystem, path);
      return DATA.has(extname(name).toLowerCase()) ? [path] : [];
    }),
  );
  return found.flat();
}
