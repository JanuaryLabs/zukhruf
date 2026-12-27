// The dataset target of `@zukhruf/nx/dataset` runs this in the project root:
// `node check.js` prints each reason that the folder is not a Hugging Face
// dataset whose card names every data file, and exits 1 when there is one
// (ADR 0037).
import { quote } from '@zukhruf/errors';
import { type DirEntry, DirFileSystem } from '@zukhruf/fs';
import {
  type DatasetFiles,
  DatasetRepository,
  RefusedCardError,
} from '@zukhruf/hugging-face';

// The entries of a project's root that are its code and its manifests.
const PROJECT = /^(?:src|dist|package\.json|project\.json|tsconfig.*\.json)$/;

/** The folder of a project, whose listings leave out the project's code, its manifests and each `node_modules`. */
class ProjectData extends DirFileSystem {
  override async readDir(folder: string): Promise<readonly DirEntry[]> {
    const entries = await super.readDir(folder);
    return entries.filter(
      ({ name }) =>
        name !== 'node_modules' && !(folder === '.' && PROJECT.test(name)),
    );
  }
}

const lines = await check(new DatasetRepository(new ProjectData('.')));
for (const line of lines) console.error(line);
if (lines.length > 0) process.exitCode = 1;

async function check(repository: DatasetRepository): Promise<string[]> {
  let dataset: DatasetFiles;
  try {
    dataset = await repository.resolve();
  } catch (error) {
    if (!(error instanceof RefusedCardError)) throw error;
    return [`${error.message}.`];
  }
  const { card, problems, undeclared } = dataset;
  return [
    ...(card.configs.length === 0
      ? [
          `${card.configsFile}: names no config. The configs of a Hugging Face dataset name the data files of each split.`,
        ]
      : []),
    ...card.configs
      .filter(({ patterns }) => patterns === undefined)
      .map(
        ({ name }) =>
          `${card.configsFile}: the config ${quote(name)} declares no data_files.`,
      ),
    ...problems.map(({ message }) => `${card.configsFile}: ${message}.`),
    ...undeclared.map(
      (file) =>
        `${quote(file)}: no split of any config in ${card.configsFile} names this data file.`,
    ),
  ];
}
