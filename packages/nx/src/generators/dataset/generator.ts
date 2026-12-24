import {
  type GeneratorCallback,
  type Tree,
  formatFiles,
  readJson,
  writeJson,
} from '@nx/devkit';

import { DatasetCard } from '@zukhruf/evals/hugging-face';

import { appDirectory } from '../app-directory.ts';
import initGenerator from '../init/generator.ts';

export interface DatasetOptions {
  /** The short name of the dataset, for example `pages`. The project is `<name>-dataset`. */
  name: string;
  /** The project folder. Defaults to `packages/<name>-dataset`. */
  directory?: string;
  /** The `config_name` of the one config of the card. Defaults to the name. */
  config?: string;
  /** The splits of the config, separated by commas. Defaults to `train,validation,test`. */
  splits?: string;
  /** More Nx project tags, separated by commas. `type:dataset` is always written. */
  tags?: string;
}

const TAG = 'type:dataset';
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// The names of datasets.Split (datasets 5.2.0, splits.py:455-457); `dev` is
// only a file-name alias of `validation` there (data_files.py:45).
const SPLITS = 'train,validation,test';

/**
 * A dataset project that is a Hugging Face dataset from its first commit
 * (ADR 0037): the tag `type:dataset`, a `README.md` card written by
 * `DatasetCard` whose one config names `data/<split>.jsonl` for each split,
 * and that file, empty. The `dataset` target passes on it. It runs `init`
 * first, which registers the dataset area. A second run keeps the project as
 * it is.
 */
export default async function datasetGenerator(
  tree: Tree,
  options: DatasetOptions,
): Promise<GeneratorCallback> {
  if (!NAME.test(options.name)) {
    throw new Error(
      `The name ${JSON.stringify(options.name)} is not lowercase words joined by dashes, for example "pages".`,
    );
  }
  if (/(?:^|-)dataset$/.test(options.name)) {
    throw new Error(
      `The name ${JSON.stringify(options.name)} already ends in dataset; the project is <name>-dataset, so give "${options.name.replace(/-?dataset$/, '') || 'pages'}".`,
    );
  }
  const name = `${options.name}-dataset`;
  const config = options.config ?? options.name;
  const splits = list(options.splits ?? SPLITS);
  const twice = splits.find((split, index) => splits.indexOf(split) !== index);
  if (twice !== undefined) {
    throw new Error(`The split "${twice}" is given twice.`);
  }
  if (splits.length === 0) {
    throw new Error('A dataset needs at least one split.');
  }

  const initTask = await initGenerator(tree);
  const { projectRoot, rootOffset } = appDirectory(
    options.directory ?? `packages/${name}`,
  );
  const projectJsonPath = `${projectRoot}/project.json`;
  if (tree.exists(projectJsonPath)) {
    const existing = readJson<{ name?: string }>(tree, projectJsonPath);
    if (existing.name !== name) {
      throw new Error(
        existing.name === undefined
          ? `${projectJsonPath} already exists and has no name.`
          : `${projectRoot} already belongs to ${existing.name}.`,
      );
    }
    return initTask;
  }

  const card = splits.reduce(
    (each, split) => each.withSplit(config, split, path(split)),
    DatasetCard.parse('README.md', `---\n---\n# ${name}\n`),
  );
  // Refuses a split name that Hugging Face datasets refuses.
  card.dataFiles(config);

  writeJson(tree, projectJsonPath, {
    name,
    $schema: `${rootOffset}node_modules/nx/schemas/project-schema.json`,
    projectType: 'library',
    tags: [TAG, ...list(options.tags ?? '').filter((tag) => tag !== TAG)],
  });
  tree.write(`${projectRoot}/README.md`, card.toString());
  for (const split of splits) {
    tree.write(`${projectRoot}/${path(split)}`, '');
  }

  await formatFiles(tree);
  return initTask;
}

// JSONL: the json builder of datasets reads it with no schema declared, a row
// is one line that a person or an agent appends, and Git diffs it by row.
function path(split: string): string {
  return `data/${split}.jsonl`;
}

function list(value: string): string[] {
  return value
    .split(',')
    .map((each) => each.trim())
    .filter((each) => each !== '');
}
