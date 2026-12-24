import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, sep } from 'node:path';

import type { Clock } from '@zukhruf/async';
import { isErrno } from '@zukhruf/fs';
import { Command, type Environment, ExitError } from '@zukhruf/process';

import type { Discoverer, Finding } from './finding.ts';
import {
  type ReadProblem,
  folderProblem,
  folderRefusal,
  refusalProblem,
} from './folder-problem.ts';
import {
  ambiguousExtensions,
  coremlFolders,
  groupTree,
  isCandidate,
  modelExtensions,
} from './folder-tree.ts';

/** `kMDItemFSName == "*.gguf"c || …`: each name suffix that can make a candidate, in any case. */
const query = [...modelExtensions, ...ambiguousExtensions, ...coremlFolders]
  .map((suffix) => `kMDItemFSName == "*${suffix}"c`)
  .join(' || ');

/** `mdutil -s` prints this, or `Indexing and searching disabled.`, under the volume's line when Spotlight does not index it. */
const disabled = /^Indexing (?:and searching )?disabled\./;

/**
 * The models that Spotlight has indexed under `home`, as loose claims: `mdfind
 * -onlyin <home>` for each model extension (elt's `#indexed`), each file kept
 * by the candidate rule of a folder read and grouped as model folders and
 * single files. macOS only: elsewhere `mdutil` is not on the PATH, and
 * `discover` rejects with the `StartError` of `@zukhruf/process` that names it.
 */
export class Spotlight implements Discoverer {
  readonly name = 'spotlight';
  readonly #home: string;
  readonly #clock: Clock;
  readonly #env: Environment;

  constructor(input: {
    readonly home: string;
    readonly clock: Clock;
    readonly env: Environment;
  }) {
    this.#home = input.home;
    this.#clock = input.clock;
    this.#env = input.env;
  }

  async *discover(signal: AbortSignal): AsyncGenerator<Finding> {
    signal.throwIfAborted();
    const volume = await this.#volume(signal);
    // A predicting check, kept on purpose: mdfind gives the same empty output
    // and exit 0 for "no match" and for "indexing off" (#7694), so a trial of
    // the query cannot tell them apart; only mdutil says which.
    const status = await this.#run('mdutil', ['-s', volume], signal);
    if (status.exitCode !== 0) throw new ExitError('mdutil', status);
    if (status.stdout.split('\n').some((line) => disabled.test(line.trim()))) {
      yield { kind: 'spotlight-off', discoverer: this.name, volume };
      return;
    }
    const found = await this.#run(
      'mdfind',
      ['-onlyin', this.#home, query],
      signal,
    );
    if (found.exitCode !== 0) throw new ExitError('mdfind', found);
    const candidates: string[] = [];
    const problems: ReadProblem[] = [];
    for (const path of new Set(found.stdout.split('\n'))) {
      if (path === '' || insideCoreml(path)) continue;
      signal.throwIfAborted();
      const coreml = coremlFolders.has(extname(path).toLowerCase());
      try {
        if (await (coreml ? isFolder(path) : isCandidate(path, basename(path))))
          candidates.push(path);
      } catch (error) {
        const refusal = folderRefusal(error);
        if (refusal !== 'absent')
          problems.push(
            refusalProblem(
              refusal,
              this.name,
              path,
              coreml ? 'folder' : 'file',
            ),
          );
      }
    }
    const configured = new Set<string>();
    for (const folder of new Set(
      candidates.flatMap((path) => [dirname(path), dirname(dirname(path))]),
    ))
      if (await holdsConfig(folder)) configured.add(folder);
    const onlyFolders = new Set<string>();
    for (const folder of new Set([...configured].map((each) => dirname(each))))
      try {
        const entries = await readdir(folder, { withFileTypes: true });
        if (
          entries.every(
            (entry) => entry.isDirectory() || entry.name.startsWith('.'),
          )
        )
          onlyFolders.add(folder);
      } catch (error) {
        const problem = folderProblem(error, this.name, folder);
        if (problem !== undefined) problems.push(problem);
      }
    yield* problems;
    const tree = {
      candidates: candidates.toSorted(),
      configured,
      onlyFolders,
      problems,
    };
    for (const { id, parts } of groupTree(tree))
      yield { kind: 'stored', source: 'Spotlight', id, claim: 'loose', parts };
  }

  /**
   * The mount point of the volume that holds `home`: what follows the
   * capacity field of the last line of `df -P`, whose fields POSIX fixes. The
   * first field may hold a space (`map auto_home`), and the mount point may too.
   */
  async #volume(signal: AbortSignal): Promise<string> {
    const run = await this.#run('df', ['-P', this.#home], signal);
    if (run.exitCode !== 0) throw new ExitError('df', run);
    const line = run.stdout.trimEnd().split('\n').at(-1) ?? '';
    const volume = /\s\d+%\s+(?<volume>\S.*)$/.exec(line)?.groups?.['volume'];
    if (volume === undefined)
      throw new Error(`df -P printed no mount point: ${JSON.stringify(line)}`);
    return volume;
  }

  #run(file: string, args: readonly string[], signal: AbortSignal) {
    return new Command(file, args, {
      env: this.#env,
      clock: this.#clock,
    }).run({ signal });
  }
}

/** Whether a folder above `path` is a Core ML folder, which a read never walks into. */
function insideCoreml(path: string): boolean {
  return dirname(path)
    .split(sep)
    .some((segment) => coremlFolders.has(extname(segment).toLowerCase()));
}

/** Whether the Core ML path that Spotlight gave is a folder, as a folder read takes it; a refusal propagates. */
async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].some((code) => isErrno(error, code)))
      return false;
    throw error;
  }
}

/** Whether `folder` holds a `config.json` file. */
async function holdsConfig(folder: string): Promise<boolean> {
  try {
    return (await stat(join(folder, 'config.json'))).isFile();
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].some((code) =>
        isErrno(error, code),
      )
    )
      return false;
    throw error;
  }
}
