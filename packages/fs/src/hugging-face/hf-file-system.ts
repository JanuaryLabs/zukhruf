import { type FileHandle, open } from 'node:fs/promises';

import {
  HubApiError,
  REGEX_COMMIT_HASH,
  downloadFileToCacheDir,
  listFiles,
} from '@huggingface/hub';

import { FileNotFoundError } from '../file-not-found-error.ts';
import {
  type DirEntry,
  type FileSystem,
  assertValidFolderName,
  byName,
} from '../file-system.ts';
import { assertValidName } from '../valid-name.ts';

export interface HfFileSystemOptions {
  /** A repository type that has commits: a bucket has none. */
  readonly repo: {
    readonly type: 'dataset' | 'model' | 'space';
    /** `<owner>/<name>`, or a bare `<name>` for a model or a dataset. */
    readonly name: string;
  };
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
const prefixes: Readonly<Record<HfFileSystemOptions['repo']['type'], string>> =
  {
    model: '',
    dataset: 'datasets/',
    space: 'spaces/',
  };

// REPO_ID_REGEX of huggingface_hub v2.7.0 (src/huggingface_hub/utils/_validators.py:28-39): \w and \b of a JavaScript regex without the v or i flag are ASCII, as re.ASCII makes them.
const repoId = /^(?:\b[\w\-.]{1,96}\b\/)?\b[\w\-.]{1,96}\b$/;

// The rule that toRepoId of @huggingface/hub 2.18.1 applies to the string
// form, as it checks no object: a space is <owner>/<name>, a model or a
// dataset is also a bare <name>.
function isRepoName({ type, name }: HfFileSystemOptions['repo']): boolean {
  // validate_repo_id of huggingface_hub v2.7.0 (src/huggingface_hub/utils/_validators.py:132-149).
  if (
    !repoId.test(name) ||
    name.includes('--') ||
    name.includes('..') ||
    name.endsWith('.git')
  )
    return false;
  return type !== 'space' || name.includes('/');
}

/**
 * A Hugging Face Hub repository at a commit as a file system. A file comes
 * through the cache folder of `@huggingface/hub`, which a cached commit reads
 * with no request. A listing of a folder asks the Hub API, also when the
 * cache folder holds every file.
 */
export class HfFileSystem implements FileSystem {
  /** `hf://datasets/<name>@<revision>` for a dataset, as HfFileSystem of huggingface_hub writes it. */
  readonly root: string;
  readonly #options: HfFileSystemOptions;
  // The folders of a commit never change, as dircache of huggingface_hub's
  // HfFileSystem keeps them.
  readonly #listings = new Map<string, readonly DirEntry[]>();

  constructor(options: HfFileSystemOptions) {
    const { repo, revision } = options;
    const repository = `${prefixes[repo.type]}${repo.name}`;
    if (!isRepoName(repo))
      throw new RangeError(
        `The name ${JSON.stringify(repo.name)} of ${repository} is not ${repo.type === 'space' ? '<owner>/<name>' : '<owner>/<name> or <name>'} whose parts are 1 to 96 of [A-Za-z0-9_.-], start and end with [A-Za-z0-9_], hold no '--' or '..', and that does not end with '.git'`,
      );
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

  /** Asks the Hub once for each folder: a second call gives the same listing with no request. */
  async readDir(name: string): Promise<readonly DirEntry[]> {
    assertValidFolderName(name);
    const kept = this.#listings.get(name);
    if (kept !== undefined) return kept;
    const listing = await this.#list(name);
    this.#listings.set(name, listing);
    return listing;
  }

  async #list(name: string): Promise<readonly DirEntry[]> {
    const { repo, revision, accessToken, hubUrl } = this.#options;
    // HubApiError keeps the status, and the Hub answers 404 for a missing
    // commit too: only the header tells a missing folder apart, as
    // hf_raise_for_status of huggingface_hub reads it.
    const last: { errorCode?: string | null } = {};
    let entries: DirEntry[];
    try {
      entries = await Array.fromAsync(
        listFiles({
          repo,
          revision,
          ...(name === '.' ? {} : { path: name }),
          recursive: false,
          ...(accessToken === undefined ? {} : { accessToken }),
          ...(hubUrl === undefined ? {} : { hubUrl }),
          fetch: async (input, init) => {
            const response = await fetch(input, init);
            last.errorCode = response.headers.get('X-Error-Code');
            return response;
          },
        }),
        (entry) => ({
          name: entry.path.slice(entry.path.lastIndexOf('/') + 1),
          isDirectory: entry.type === 'directory',
        }),
      );
    } catch (error) {
      if (
        error instanceof HubApiError &&
        error.statusCode === 404 &&
        last.errorCode === 'EntryNotFound'
      )
        throw new FileNotFoundError(name, this.root, { cause: error });
      throw error;
    }
    return entries.sort(byName);
  }

  /** The root: git already names the bytes of a commit. */
  snapshot(): Promise<string> {
    return Promise.resolve(this.root);
  }
}
