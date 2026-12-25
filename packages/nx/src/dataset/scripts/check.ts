// The dataset target of `@zukhruf/nx/dataset` runs this in the project root:
// `node check.js` prints each reason that the folder is not a Hugging Face
// dataset whose card names every data file, and exits 1 when there is one
// (ADR 0037).
import { type DirEntry, DirFileSystem } from '@zukhruf/fs';
import {
  type DataFilesProblem,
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
    // The message names the file, README.md or .huggingface.yaml.
    return [error.message];
  }
  const { card, problems, undeclared } = dataset;
  return [
    ...(card.configs.length === 0
      ? [
          'README.md names no config. A Hugging Face dataset has a card in README.md whose configs name the data files of each split.',
        ]
      : []),
    ...card.configs
      .filter(({ patterns }) => patterns === undefined)
      .map(
        ({ name }) => `README.md: the config ${name} declares no data_files.`,
      ),
    ...problems.flatMap(describe),
    ...undeclared.map(
      (file) =>
        `${file}: no split of any config in README.md names this data file.`,
    ),
  ];
}

// HfDatasetLayout of @zukhruf/evals says the same problems in the message of
// an error (docs/copied-code.md of evals).
function describe(problem: DataFilesProblem): string[] {
  switch (problem.kind) {
    case 'unmatched-pattern':
      return [
        `README.md: the path ${problem.pattern} of the split ${problem.split} of the config ${problem.config} matches no data file.`,
      ];
    case 'unsupported-pattern':
      return [
        `README.md: the path ${problem.pattern} of the split ${problem.split} of the config ${problem.config} holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, which is not supported.`,
      ];
    case 'unplaced-files':
      return problem.files.map(
        (file) =>
          `${file}: the search of datasets for the files of the config ${problem.config} leaves this data file out.`,
      );
    case 'unsupported-files':
      return problem.files.map(
        (file) =>
          `${file}: the search of datasets for the files of the config ${problem.config} reads a log or an agent task here, not a table.`,
      );
    case 'refused-split-name':
      return [
        `${problem.file}: the name gives the config ${problem.config} the split ${problem.split}, which has a dash.`,
      ];
    case 'no-data-files':
      return [`README.md: the config ${problem.config} has no data file.`];
  }
}
