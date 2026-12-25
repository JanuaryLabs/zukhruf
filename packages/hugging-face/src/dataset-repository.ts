import { FileNotFoundError, type FileSystem, readFile } from '@zukhruf/fs';

import { DatasetCard } from './dataset-card.ts';
import type { DatasetFiles } from './dataset-files.ts';

const README = 'README.md';
const STANDALONE_YAML = '.huggingface.yaml';

/** A dataset repository as a folder: README.md, .huggingface.yaml and the data files. */
export class DatasetRepository {
  readonly #fileSystem: FileSystem;

  constructor(fileSystem: FileSystem) {
    this.#fileSystem = fileSystem;
  }

  /**
   * Reads README.md and .huggingface.yaml (each may be absent), lists every
   * file, resolves. Rejects with RefusedCardError; every other error is the
   * file system's own.
   */
  async resolve(): Promise<DatasetFiles> {
    const [readme, yaml, paths] = await Promise.all([
      this.#readIfPresent(README),
      this.#readIfPresent(STANDALONE_YAML),
      this.#list('.'),
    ]);
    const readmeCard = DatasetCard.parse(README, readme ?? '');
    const card =
      yaml === undefined
        ? readmeCard
        : readmeCard.replacedBy(STANDALONE_YAML, yaml);
    return card.resolve(paths);
  }

  async #readIfPresent(name: string): Promise<string | undefined> {
    try {
      return await readFile(this.#fileSystem, name, 'utf8');
    } catch (error) {
      if (error instanceof FileNotFoundError) return undefined;
      throw error;
    }
  }

  /** The files of the folder and of each folder below it, relative to the root. */
  async #list(folder: string): Promise<readonly string[]> {
    const entries = await this.#fileSystem.readDir(folder);
    const found = await Promise.all(
      entries.map(async ({ name, isDirectory }) => {
        const path = folder === '.' ? name : `${folder}/${name}`;
        return isDirectory ? this.#list(path) : [path];
      }),
    );
    return found.flat();
  }
}
