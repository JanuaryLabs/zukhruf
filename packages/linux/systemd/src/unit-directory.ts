import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readlink, rm, stat } from 'node:fs/promises';
import { posix } from 'node:path';

import type { Clock } from '@zukhruf/async';
import {
  type DirEntry,
  DirFileSystem,
  FileNotFoundError,
  atomicWrite,
  draftSuffixLength,
  isErrno,
  isMissingFileError,
  readFile,
} from '@zukhruf/fs';

import {
  DropInLinkedError,
  DropInShadowedError,
  PermissionDeniedError,
  ProgramFailedError,
  UnitLinkedError,
  UnitMaskedError,
  UnitShadowedError,
} from './errors.ts';
import type { Systemctl } from './manager.ts';
import {
  type AbsolutePath,
  type TemplateName,
  UNIT_TYPES,
  type UnitType,
  isAbsolutePath,
  isUnitName,
  typeOfName,
} from './names.ts';
import type { CancelOptions } from './program.ts';
import {
  type DropIn,
  type DropInId,
  type UnitFile,
  checkDropInName,
  checkFileName,
  isDropInName,
} from './unit-file.ts';
import {
  type RuntimeOptions,
  type UnitFileName,
  UnitFiles,
} from './unit-files.ts';
import type { ManagerKind } from './values.ts';

/** A folder of unit files on this machine that a program may write. */
export interface UnitFolder<M extends ManagerKind> extends Systemctl {
  folder(options?: RuntimeOptions): Promise<AbsolutePath>;
  /** Writes each unit file whose bytes differ, and enables each unit that has an [Install] section. */
  install(
    files: readonly [UnitFile<M>, ...UnitFile<M>[]],
    options?: RuntimeOptions,
  ): Promise<void>;
  /** Removes the files, and what an install did with them. Resolves when none is there. */
  uninstall(
    names: readonly UnitFileName[],
    options?: RuntimeOptions,
  ): Promise<void>;
  /** The name of each regular file in the folder that has the suffix of a unit, sorted. A file of 0 bytes is a mask, and is left out. No folder gives []. */
  installed(options?: RuntimeOptions): Promise<readonly UnitFileName[]>;
  /** Writes the drop-ins whose bytes differ, and starts nothing. */
  installDropIns(
    files: readonly [DropIn<M>, ...DropIn<M>[]],
    options?: RuntimeOptions,
  ): Promise<void>;
  /** Removes the drop-ins, and nothing else. Resolves when none is there. */
  uninstallDropIns(
    ids: readonly DropInId[],
    options?: RuntimeOptions,
  ): Promise<void>;
  /** Each regular file that systemd would read as a drop-in, in the order of the folders and the names. No folder gives []. */
  installedDropIns(options?: RuntimeOptions): Promise<readonly DropInId[]>;
}

/** Rejects when a mask or a symlink is at the place of one of the files: a rename replaces it without a word. */
export async function checkReplaceable(
  place: Systemctl,
  names: readonly UnitFileName[],
  directory: UnitDirectory,
  options?: CancelOptions,
): Promise<void> {
  for (const name of names) {
    const found = await directory.look(name);
    if (found === 'mask') throw await maskedError(place, name, options);
    if (found === 'link') throw new UnitLinkedError(name);
  }
}

/** Rejects when systemd reads another file of one of the names first, in one of `folders`. It says nothing about a file that it leaves out. A symlink that points at the file of the call is another name for it, and systemd loads that file. */
export async function checkFirst(
  place: Systemctl,
  names: readonly UnitFileName[],
  directory: UnitDirectory,
  folders: readonly AbsolutePath[],
  options?: CancelOptions,
): Promise<void> {
  for (const name of names)
    for (const folder of folders) {
      const first = directory.beside(folder);
      const found = await first.look(name);
      if (found === 'nothing') continue;
      if (found === 'mask') throw await maskedError(place, name, options);
      if (
        found === 'link' &&
        (await first.linkTarget(name)) === directory.at(name)
      )
        break;
      throw new UnitShadowedError(name, `${folder}/${name}`);
    }
}

/** The error for a mask in a folder. `is-enabled` reads the files, so it sees a mask that a manager has not loaded. */
export async function maskedError(
  place: Systemctl,
  name: UnitFileName,
  options?: CancelOptions,
): Promise<UnitMaskedError> {
  const args = ['is-enabled', '--', name] as const;
  try {
    const stdout = await place.systemctl(args, options);
    // A mask in /run under an enabled file in a folder that comes first.
    return new UnitMaskedError(
      { program: 'systemctl', args, exitCode: 0, stdout, stderr: '' },
      name,
    );
  } catch (error) {
    if (error instanceof ProgramFailedError)
      return new UnitMaskedError(error, name);
    throw error;
  }
}

/** Undoes for the vendor's units what `disable` did to them: systemd 263 masks a symlink that the vendor ships. */
export async function presetVendors(
  place: Systemctl,
  names: readonly UnitFileName[],
  options?: RuntimeOptions,
): Promise<void> {
  const { persistent, runtime } = places(options);
  const unitFiles = new UnitFiles(place);
  for (const name of names) {
    const state = await unitFiles.state(name, options);
    // `preset` rejects for a generated and for a transient unit.
    if (state === undefined || state === 'generated' || state === 'transient')
      continue;
    if (options?.runtime === true) {
      // Only this takes a mask out of /run. The symlinks that it makes there go.
      await unitFiles.preset([name], runtime);
      if ((await unitFiles.state(name, options)) === 'enabled-runtime')
        await unitFiles.disable([name], runtime);
    }
    await unitFiles.preset([name], persistent);
  }
}

/** The options for the symlinks that stay, and for those in /run. */
export function places(options?: CancelOptions) {
  const persistent: CancelOptions =
    options?.signal === undefined ? {} : { signal: options.signal };
  const runtime: RuntimeOptions = { ...persistent, runtime: true };
  return { persistent, runtime };
}

/** Whether systemd finds the header of an [Install] section, as `config_parse()` and `parse_line()` of conf-parser.c read a file, with `read_line()` of fileio.c: a line ends at a newline, a carriage return or a NUL, and a newline and a carriage return side by side, in either order, are one end, also with a NUL after them or after one of them; a `#` or a `;` at its start makes it a comment; the first byte order mark at the start of a line that is no comment goes, on whatever line it is, and a `#` after it makes no comment; an odd number of `\` at its end joins the next line that is no comment, with a space; and the header is the whole line but the spaces and tabs around it. */
export function hasInstallSection(text: string): boolean {
  let line = '';
  let isMarkSeen = false;
  for (const part of text.split(/(?:\r\n?|\n\r?)\0?|\0/)) {
    if (/^[ \t]*[#;]/.test(part)) continue;
    if (!isMarkSeen && part.startsWith('\uFEFF')) {
      isMarkSeen = true;
      line += part.slice(1);
    } else line += part;
    if (/(?<!\\)(?:\\\\)*\\$/.test(line)) {
      line = `${line.slice(0, -1)} `;
      continue;
    }
    if (isInstallHeader(line)) return true;
    line = '';
  }
  return isInstallHeader(line);
}

function isInstallHeader(line: string): boolean {
  return /^[ \t]*\[Install\][ \t]*$/.test(line);
}

export function hasBytes(bytes: Buffer | undefined, text: string): boolean {
  return bytes?.equals(Buffer.from(text)) === true;
}

/** The first `@` ends the prefix, so `l@.conf.service` is the instance `.conf` of `l@.service`. */
export function isTemplate(
  name: UnitFileName,
): name is TemplateName<Exclude<UnitType, 'scope'>> {
  return name.indexOf('@') === name.lastIndexOf('.') - 1;
}

export function isUnitFileName(name: string): name is UnitFileName {
  return isUnitName(name) && !name.endsWith('.scope');
}

/** The names and the texts of a call, read once. They can come from a class outside this package, and a name must not leave the folder. */
export function checkedTexts(
  files: readonly UnitFile[],
): ReadonlyMap<UnitFileName, string> {
  const texts = new Map<UnitFileName, string>();
  for (const { name, text } of files) {
    checkUnitFileName(name);
    if (texts.has(name))
      throw new RangeError(`An install takes one file of ${name}, not two`);
    if (text === '')
      throw new RangeError(
        `The file of ${name} is empty, and systemd reads an empty file as a mask`,
      );
    texts.set(name, text);
  }
  return texts;
}

function checkUnitFileName(name: UnitFileName): void {
  const type = typeOfName(name);
  if (type === undefined || type === 'scope')
    throw new RangeError(
      `${JSON.stringify(name)} has no suffix of a unit that has a file`,
    );
  checkFileName(name, type);
}

export function isFileName(name: UnitFileName): boolean {
  try {
    checkUnitFileName(name);
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

type DropInTexts = ReadonlyMap<
  DropInId['unit'],
  ReadonlyMap<DropInId['name'], string>
>;

/** The names and the texts of a call by their folders, read once, as `checkedTexts()`. An empty text is right here: it hides a drop-in of that name in a folder that systemd reads later. */
export function checkedDropIns(files: readonly DropIn[]): DropInTexts {
  const folders = new Map<DropInId['unit'], Map<DropInId['name'], string>>();
  for (const { unit, name, text } of files) {
    checkDropInId({ unit, name });
    const texts = folders.getOrInsertComputed(unit, () => new Map());
    if (texts.has(name))
      throw new RangeError(
        `An install takes one drop-in ${JSON.stringify(name)} of ${unit}, not two`,
      );
    texts.set(name, text);
  }
  return folders;
}

function checkDropInId({ unit, name }: DropInId): void {
  if (!isUnitType(unit)) {
    const type = typeOfName(unit);
    if (type === undefined)
      throw new RangeError(
        `${JSON.stringify(unit)} is neither a unit type nor the name of a unit`,
      );
    checkFileName(unit, type);
  }
  checkDropInName(name);
}

export function isDropInId(id: DropInId): boolean {
  try {
    checkDropInId(id);
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

function isUnitType(value: string): value is UnitType {
  return UNIT_TYPES.some((type) => type === value);
}

/** What is at the place of a unit file. `mask`: a symlink to /dev/null or an empty file, however somebody made it. */
type Place = 'nothing' | 'file' | 'mask' | 'link';

/** Where the symlinks of a dependency are, which `enable` makes and `disable` removes. */
const DEPENDENCY_FOLDER = /\.(?:wants|requires|upholds)$/;

/** The files of one folder that an install writes. `@zukhruf/fs` reads no symlink, and makes and removes no folder and no file (zukhruf #10502). */
export abstract class WrittenDirectory<N extends string> {
  readonly #path: string;
  readonly #files: DirFileSystem;

  constructor(path: string) {
    this.#path = path;
    this.#files = new DirFileSystem(path);
  }

  /** undefined: there is no such file. */
  async bytes(name: N): Promise<Buffer | undefined> {
    try {
      return await permitted(readFile(this.#files, name));
    } catch (error) {
      if (error instanceof FileNotFoundError) return undefined;
      throw error;
    }
  }

  async holds(name: N, text: string): Promise<boolean> {
    return hasBytes(await this.bytes(name), text);
  }

  /** Replaces the file in one step. The draft of `atomicWrite` adds 41 characters to the name, so one of more than 214 rejects (zukhruf #10501). */
  async write(name: N, text: string, clock: Clock): Promise<void> {
    await permitted(atomicWrite(this.at(name), text, { clock, mode: 0o644 }));
  }

  async remove(name: string): Promise<void> {
    await permitted(rm(this.at(name), { force: true }));
  }

  /** Removes the drafts that a killed `atomicWrite` left. No other call writes one now: the lock of a manager says so, and a tree takes one call at a time. */
  async removeDrafts(names: readonly N[]): Promise<void> {
    for (const { name: entry } of await this.entries('.'))
      if (
        entry.endsWith('.tmp') &&
        names.some(
          (name) =>
            entry.startsWith(`${name}.`) &&
            entry.length === name.length + draftSuffixLength,
        )
      )
        await this.remove(entry);
  }

  at(...names: readonly string[]): string {
    return posix.join(this.#path, ...names);
  }

  protected async entries(folder: string): Promise<readonly DirEntry[]> {
    try {
      return await permitted(this.#files.readDir(folder));
    } catch (error) {
      if (error instanceof FileNotFoundError) return [];
      throw error;
    }
  }
}

/** The unit files of one folder. */
export class UnitDirectory extends WrittenDirectory<UnitFileName> {
  async make(): Promise<void> {
    await makeFolder(this.at());
  }

  async installed(): Promise<readonly UnitFileName[]> {
    const names: UnitFileName[] = [];
    for (const { name } of await this.entries('.'))
      if (isUnitFileName(name) && (await this.look(name)) === 'file')
        names.push(name);
    return names.toSorted();
  }

  /** What each folder of drop-ins is for. A symlink to a folder is not listed. */
  async dropInUnits(): Promise<readonly DropInId['unit'][]> {
    const units: DropInId['unit'][] = [];
    for (const { name, isDirectory } of await this.entries('.')) {
      if (!isDirectory || !name.endsWith('.d')) continue;
      const unit = name.slice(0, -'.d'.length);
      if (isUnitType(unit) || isUnitName(unit)) units.push(unit);
    }
    return units;
  }

  async look(name: UnitFileName): Promise<Place> {
    const found = await statsIfThere(lstat(this.at(name)));
    if (found === undefined || found.isDirectory()) return 'nothing';
    if (await this.isMasked(name)) return 'mask';
    return found.isSymbolicLink() ? 'link' : 'file';
  }

  /** What a symlink points at, without the symlinks after it. */
  async linkTarget(name: UnitFileName): Promise<string> {
    return posix.resolve(this.at(), await permitted(readlink(this.at(name))));
  }

  /** Also a linked unit file or a mask: `disable` would remove the symlink that `systemctl link` made, and on systemd 259 the mask. A symlink to a file that is gone is none. */
  async hasUnitFile(name: UnitFileName): Promise<boolean> {
    if (await this.isMasked(name)) return true;
    const target = await this.target(name);
    return target !== undefined && !target.isDirectory();
  }

  /** The names that have no unit file here, as `hasUnitFile()` says. */
  async without(
    names: readonly UnitFileName[],
  ): Promise<readonly UnitFileName[]> {
    const absent: UnitFileName[] = [];
    for (const name of names)
      if (!(await this.hasUnitFile(name))) absent.push(name);
    return absent;
  }

  /** The instances of a template that a symlink in the folder enables, also when the symlink points at nothing. */
  async linkedInstances(
    template: UnitFileName,
  ): Promise<readonly UnitFileName[]> {
    const suffix = template.indexOf('@') + 1;
    const isInstance = (name: string): name is UnitFileName =>
      name.length > template.length &&
      name.startsWith(template.slice(0, suffix)) &&
      name.endsWith(template.slice(suffix));
    const instances = new Set<UnitFileName>();
    for (const { name: links, isDirectory } of await this.entries('.')) {
      if (!isDirectory || !DEPENDENCY_FOLDER.test(links)) continue;
      for (const { name } of await this.entries(links)) {
        if (!isInstance(name)) continue;
        // systemd 263 disables a symlink of the vendor with a mask on it.
        if (!(await this.isMasked(links, name))) instances.add(name);
      }
    }
    return [...instances];
  }

  /** Another folder of the same system. */
  beside(folder: string): UnitDirectory {
    return new UnitDirectory(folder);
  }

  /** What is at the end of the symlinks of a path. undefined: also for a symlink that points at nothing or at itself. */
  protected async target(
    ...names: readonly string[]
  ): Promise<Stats | undefined> {
    try {
      return await statsIfThere(stat(this.at(...names)));
    } catch (error) {
      if (isErrno(error, 'ELOOP')) return undefined;
      throw error;
    }
  }

  protected async isMasked(...names: readonly string[]): Promise<boolean> {
    const target = await this.target(...names);
    return target !== undefined && isMask(target);
  }
}

/** The unit files of one folder of a tree, whose symlinks start at the root of the tree and not at that of this machine. */
export class TreeUnitDirectory extends UnitDirectory {
  readonly #root: string;

  constructor(path: string, root: string) {
    super(path);
    this.#root = root;
  }

  /**
   * Rejects when a symlink leads the folder out of the tree, when its symlinks go in a circle, or when it is behind more than `MAX_FOLDER_LINKS` of them. A symlink to nothing passes: an image can ship `usr/local` as one.
   *
   * This looks before the act, because `systemctl` does not say it: it reads the folder behind an absolute symlink on the machine that runs, on systemd 259 and 263, and answers from there with 0.
   */
  async checkInside(): Promise<void> {
    await this.#chaseInside();
  }

  /**
   * Rejects as `checkInside()`, and when a symlink points at nothing or a folder of dependencies in the folder is a symlink: inside the tree too, an install does not find an old symlink of an instance there.
   *
   * This looks before the act, because the trial is not safe: `systemctl` follows an absolute symlink on the machine that runs, changes files there and exits with 0. On systemd 259 `enable`, `mask`, `set-default` and `revert` do so. Systemd 263 writes behind the same symlink from the root of the tree, but its `revert` still deletes drop-ins on the machine that runs.
   */
  async checkWritable(): Promise<void> {
    const { path, dangling } = await this.#chaseInside();
    if (dangling !== undefined)
      throw new RangeError(
        `The symlink ${JSON.stringify(dangling)} points at nothing in the tree`,
      );
    for (const { name } of await this.entries('.')) {
      if (!DEPENDENCY_FOLDER.test(name)) continue;
      const found = await statsIfThere(lstat(this.at(name)));
      if (found?.isSymbolicLink() === true)
        throw new RangeError(
          `${JSON.stringify(this.#inTree(posix.join(path, name)))} in the tree is a symlink, and not a folder`,
        );
    }
  }

  override async linkTarget(name: UnitFileName): Promise<string> {
    const target = await permitted(readlink(this.at(name)));
    return posix.join(
      this.#root,
      posix.resolve(this.#inTree(this.at()), target),
    );
  }

  override beside(folder: string): TreeUnitDirectory {
    return new TreeUnitDirectory(folder, this.#root);
  }

  protected override async target(
    ...names: readonly string[]
  ): Promise<Stats | undefined> {
    const { path } = await chase(this.#root, this.at(...names));
    return path === undefined ? undefined : statsIfThere(lstat(path));
  }

  /** As `null_or_empty_path_with_root()` of systemd: a tree usually has no /dev/null, so a symlink to it is a mask by its path. */
  protected override async isMasked(
    ...names: readonly string[]
  ): Promise<boolean> {
    const { path } = await chase(this.#root, this.at(...names));
    return (
      path === posix.join(this.#root, 'dev/null') || super.isMasked(...names)
    );
  }

  async #chaseInside() {
    const chased = await chase(this.#root, this.at());
    if (chased.leaving !== undefined)
      throw new RangeError(
        `The symlink ${JSON.stringify(chased.leaving)} leads out of the tree`,
      );
    if (chased.path === undefined && chased.stop === 'circle')
      throw new RangeError(
        `The symlinks at ${JSON.stringify(chased.circle)} go in a circle`,
      );
    if (chased.path === undefined || chased.links > MAX_FOLDER_LINKS)
      throw new RangeError(
        `The folder ${JSON.stringify(this.#inTree(this.at()))} in the tree is behind more than ${MAX_FOLDER_LINKS} symlinks`,
      );
    return chased;
  }

  #inTree(path: string): string {
    return `/${posix.relative(this.#root, path)}`;
  }
}

/** The kernel follows no more symlinks in one path. */
const MAX_LINKS = 40;

/** systemd 259 follows 31 symlinks in one path and no more, and `disable` goes through a folder twice: a symlink that `enable` made in it points at a unit file in the same folder. So that path has 2 x 15 + 1. */
const MAX_FOLDER_LINKS = 15;

/** Each symlink is a path in the tree. */
type Chased = {
  /** The first symlink that leads out of the tree for a program that does not know the root, such as Node.js. */
  leaving: string | undefined;
} & (
  | {
      /** Has no symlink left, and can end with names that are not there. */
      path: string;
      /** A symlink whose own target is not there. */
      dangling: string | undefined;
      /** How many symlinks the walk followed. */
      links: number;
    }
  | {
      path: undefined;
      stop: 'circle';
      /** The first symlink of the circle that the walk came to. */
      circle: string;
    }
  /** The walk came to a symlink after `MAX_LINKS` others. */
  | { path: undefined; stop: 'too many' }
);

/**
 * Follows the symlinks of a path below `root` as `chase()` of systemd 263 does with CHASE_NONEXISTENT: an absolute symlink starts again at the root, and a `..` at the root stays there. It does not follow a symlink in the root itself. Other than `chase()`, it lets a `..` follow a file.
 */
async function chase(root: string, path: string): Promise<Chased> {
  const todo = posix.relative(root, path).split('/');
  let done = '/';
  let link: string | undefined;
  let leaving: string | undefined;
  // How many names were left after the symlink. With so many left or more, the
  // walk is still in the target of a symlink.
  let afterLink = Infinity;
  // The symlinks whose targets the walk is still in, each with its own such count.
  // One that comes again in its own target is a circle; one that comes again
  // after it, as in `a/../a`, is not.
  const open = new Map<string, number>();
  let links = 0;
  for (let part = todo.shift(); part !== undefined; part = todo.shift()) {
    if (part === '..' && done === '/' && root !== '/') leaving ??= link;
    const next = posix.join(done, part);
    const at = posix.join(root, next);
    const found = await statsIfThere(lstat(at));
    if (found === undefined)
      return {
        path: todo.includes('..') ? at : posix.join(at, ...todo),
        leaving,
        dangling: todo.length >= afterLink ? link : undefined,
        links,
      };
    if (!found.isSymbolicLink() || next === '/') {
      done = next;
      continue;
    }
    for (const [name, left] of open) if (todo.length < left) open.delete(name);
    if (open.has(next))
      return { path: undefined, leaving, stop: 'circle', circle: next };
    if (links === MAX_LINKS)
      return { path: undefined, leaving, stop: 'too many' };
    links += 1;
    open.set(next, todo.length);
    link = next;
    afterLink = Math.min(afterLink, todo.length);
    const target = await permitted(readlink(at));
    if (posix.isAbsolute(target)) {
      if (root !== '/') leaving ??= link;
      done = '/';
    }
    todo.unshift(...target.split('/'));
  }
  return { path: posix.join(root, done), leaving, dangling: undefined, links };
}

/** The drop-ins below one folder of unit files. It asks no manager. */
export class DropInFolders {
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
  }

  /** Changes nothing when a symlink is in the way of one of them. */
  async write(dropIns: DropInTexts, clock: Clock): Promise<void> {
    const changes: {
      directory: DropInDirectory;
      name: DropInId['name'];
      text: string;
    }[] = [];
    for (const [unit, texts] of dropIns) {
      const directory = this.#directory(unit);
      for (const [name, text] of texts) {
        await directory.checkUnlinked({ unit, name });
        if (!(await directory.holds(name, text)))
          changes.push({ directory, name, text });
      }
    }
    for (const [unit, texts] of dropIns)
      await this.#directory(unit).removeDrafts([...texts.keys()]);
    for (const { directory } of changes) await directory.make();
    // No abort between two writes, so a kill rarely leaves a part of the set.
    for (const { directory, name, text } of changes)
      await directory.write(name, text, clock);
  }

  /** Rejects when something is at the path of one of them: also a symlink that points at nothing and a folder hide a drop-in of that name in a folder that systemd reads later. */
  async checkHidesNone(dropIns: DropInTexts): Promise<void> {
    for (const [unit, texts] of dropIns)
      for (const name of texts.keys()) {
        const directory = this.#directory(unit);
        const path = directory.at(name);
        const found = await this.look(directory.at(), name);
        if (found !== undefined && isAbsolutePath(path))
          throw new DropInShadowedError({ unit, name }, path);
      }
  }

  /** What is at a name in a folder `<unit>.d`, which can be a symlink. */
  protected async look(
    folder: string,
    name: DropInId['name'],
  ): Promise<Stats | undefined> {
    try {
      return await statsIfThere(lstat(posix.join(folder, name)));
    } catch (error) {
      // systemd reads no drop-in behind a folder that is a circle.
      if (
        isErrno(error, 'ELOOP') &&
        (await new DropInDirectory(folder).isLinked())
      )
        return undefined;
      throw error;
    }
  }

  async remove(ids: readonly DropInId[]): Promise<void> {
    for (const { unit, name } of ids) {
      const directory = this.#directory(unit);
      if (await directory.isLinked()) continue;
      if (await directory.hasFile(name)) await directory.remove(name);
      await directory.removeDrafts([name]);
    }
  }

  async installed(): Promise<readonly DropInId[]> {
    const ids: DropInId[] = [];
    for (const unit of await new UnitDirectory(this.#path).dropInUnits())
      for (const name of await this.#directory(unit).installed())
        ids.push({ unit, name });
    return ids.filter(isDropInId);
  }

  #directory(unit: DropInId['unit']): DropInDirectory {
    return new DropInDirectory(posix.join(this.#path, `${unit}.d`));
  }
}

/** The drop-ins below one folder of a tree, whose symlinks start at the root of the tree and not at that of this machine. */
export class TreeDropInFolders extends DropInFolders {
  readonly #root: string;

  constructor(path: string, root: string) {
    super(path);
    this.#root = root;
  }

  protected override async look(
    folder: string,
    name: DropInId['name'],
  ): Promise<Stats | undefined> {
    const { path } = await chase(this.#root, folder);
    return path === undefined ? undefined : super.look(path, name);
  }
}

/** The drop-ins of one `unit`: the folder `<unit>.d`. */
class DropInDirectory extends WrittenDirectory<DropInId['name']> {
  async make(): Promise<void> {
    await makeFolder(this.at());
  }

  async installed(): Promise<readonly DropInId['name'][]> {
    const names: DropInId['name'][] = [];
    for (const { name } of await this.entries('.'))
      if (isDropInName(name) && (await this.hasFile(name))) names.push(name);
    return names;
  }

  async hasFile(name: DropInId['name']): Promise<boolean> {
    const found = await statsIfThere(lstat(this.at(name)));
    return found?.isFile() === true;
  }

  /** systemd follows a symlink to a folder, which can hold the drop-ins of other units too. */
  async isLinked(): Promise<boolean> {
    const folder = await statsIfThere(lstat(this.at()));
    return folder?.isSymbolicLink() === true;
  }

  /** A rename replaces a symlink without a word. One to /dev/null hides a drop-in of that name in a folder that systemd reads later. */
  async checkUnlinked(id: DropInId): Promise<void> {
    const path = this.at(id.name);
    // The folder first: the kernel refuses a path through one that is a circle.
    if (
      (await this.isLinked()) ||
      (await statsIfThere(lstat(path)))?.isSymbolicLink() === true
    )
      throw new DropInLinkedError(id, path);
  }
}

/** Makes the folder and each missing one above it, with mode 0755 whatever the umask, as systemctl makes them: another user, and the manager of another user, reads the files there. `mkdir` never gives more than this mode, so the `chmod` only adds what the umask took. A folder that is there keeps its mode. */
export async function makeFolder(path: string): Promise<void> {
  const mode = 0o755;
  const first = await permitted(mkdir(path, { recursive: true, mode }));
  if (first === undefined) return;
  for (let made = path; made.length >= first.length; made = posix.dirname(made))
    await permitted(chmod(made, mode));
}

/** As `null_or_empty()` of systemd. */
function isMask(stats: Stats): boolean {
  return stats.isCharacterDevice() || (stats.isFile() && stats.size === 0);
}

/** undefined: nothing is there. For a `stat`, also a symlink that points at nothing. An `ELOOP` rejects: for an `lstat` it comes from the folders in front of the name, and says nothing about the name. */
export async function statsIfThere(
  work: Promise<Stats>,
): Promise<Stats | undefined> {
  try {
    return await permitted(work);
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

export async function permitted<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (
      Error.isError(error) &&
      (isErrno(error, 'EACCES') || isErrno(error, 'EPERM'))
    )
      throw new PermissionDeniedError(error);
    throw error;
  }
}
