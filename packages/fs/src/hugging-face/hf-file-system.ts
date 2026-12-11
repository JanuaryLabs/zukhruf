import { type FileHandle, open } from 'node:fs/promises';

import {
  REGEX_COMMIT_HASH,
  type RepoDesignation,
  type RepoType,
  downloadFileToCacheDir,
} from '@huggingface/hub';

import { FileNotFoundError } from '../file-not-found-error.ts';
import type { FileSystem } from '../file-system.ts';
import { assertValidName } from '../valid-name.ts';

export interface HfFileSystemOptions {
  readonly repo: RepoDesignation;
  /** A 40-character commit. */
  readonly revision: string;
  /** The cache folder, for example `getHFHubCachePath()` of `@huggingface/hub`. */
  readonly cacheDir: string;
  /** Only for a gated or private repository. */
  readonly accessToken?: string;
  /** A mirror or a self-hosted Hub. */
  readonly hubUrl?: string;
}

// The prefix of a repository in the paths of HfFileSystem of huggingface_hub
// (REPO_TYPES_URL_PREFIXES of its constants.py): a model has none.
const prefixes: Readonly<Record<RepoType, string>> = {
  model: '',
  dataset: 'datasets/',
  space: 'spaces/',
  kernel: 'kernels/',
  bucket: 'buckets/',
};

/**
 * A Hugging Face Hub repository at a commit as a file system. A file comes
 * through the cache folder of `@huggingface/hub`, which a cached commit reads
 * with no request.
 */
export class HfFileSystem implements FileSystem {
  /** `hf://datasets/<name>@<revision>` for a dataset, as HfFileSystem of huggingface_hub writes it. */
  readonly root: string;
  readonly #options: HfFileSystemOptions;

  constructor(options: HfFileSystemOptions) {
    const { repo, revision } = options;
    const repository =
      typeof repo === 'string' ? repo : `${prefixes[repo.type]}${repo.name}`;
    if (!REGEX_COMMIT_HASH.test(revision))
      throw new RangeError(
        `The revision ${JSON.stringify(revision)} of ${repository} is not a 40-character commit: pin the commit`,
      );
    this.root = `hf://${repository}@${revision}`;
    this.#options = options;
  }

  async open(name: string): Promise<FileHandle> {
    assertValidName(name);
    let path: string;
    try {
      path = await downloadFileToCacheDir({ ...this.#options, path: name });
    } catch (error) {
      // @huggingface/hub throws a plain Error with this message, and no class
      // or code, when the commit has no such path
      // (download-file-to-cache-dir.ts:98 of 2.18.1).
      if (
        Error.isError(error) &&
        error.message === `cannot get path info for ${name}`
      )
        throw new FileNotFoundError(name, this.root, { cause: error });
      throw error;
    }
    return open(path, 'r');
  }

  /** The root: git already names the bytes of a commit. */
  snapshot(): Promise<string> {
    return Promise.resolve(this.root);
  }
}
