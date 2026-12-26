import { realpath } from 'node:fs/promises';
import { posix } from 'node:path';

import { ProgramFailedError, UnitNotFoundError } from './errors.ts';
import type { AbsolutePath } from './names.ts';
import {
  type CancelOptions,
  type SystemdOptions,
  UNATTENDED,
  completeSystemdProgram,
} from './program.ts';
import {
  TreeDropInFolders,
  TreeUnitDirectory,
  type UnitDirectory,
  type UnitFolder,
  checkFirst,
  checkReplaceable,
  checkedDropIns,
  checkedTexts,
  hasBytes,
  hasInstallSection,
  isDropInId,
  isTemplate,
  permitted,
  places,
  presetVendors,
} from './unit-directory.ts';
import type { DropIn, DropInId, UnitFile } from './unit-file.ts';
import {
  type RuntimeOptions,
  type UnitFileName,
  type UnitFileSummary,
  UnitFiles,
} from './unit-files.ts';
import type { ManagerKind } from './values.ts';

export type TreeTarget =
  | readonly [runtimeScope: '--global']
  | readonly [
      runtimeScope: '--global' | '--system',
      root: `--root=${AbsolutePath}`,
    ];

export type TreeKind<T extends TreeTarget> = T[0] extends '--system'
  ? ManagerKind
  : 'any';

interface SearchedFolder {
  /** From the root of the tree. */
  path: string;
  /** What the verbs of systemctl do there. `revert` removes drop-ins also from the control and the transient folders. */
  use: 'written' | 'read';
}

/**
 * The folders where `systemctl --root=` looks for a unit file, each before those that it hides, as `lookup_paths_init()` of systemd 259 and 263 lists them.
 *
 * The list is by hand, because no program gives that of a tree: `systemd-analyze unit-paths` refuses `--root=`, and `systemctl show` needs a manager.
 */
export const SEARCHED: Record<'system' | 'user', readonly SearchedFolder[]> = {
  system: [
    { path: 'etc/systemd/system.control', use: 'written' },
    { path: 'run/systemd/system.control', use: 'written' },
    { path: 'run/systemd/transient', use: 'written' },
    { path: 'run/systemd/generator.early', use: 'read' },
    { path: 'etc/systemd/system', use: 'written' },
    { path: 'etc/systemd/system.attached', use: 'read' },
    { path: 'run/systemd/system', use: 'written' },
    { path: 'run/systemd/system.attached', use: 'read' },
    { path: 'run/systemd/generator', use: 'read' },
    { path: 'usr/local/lib/systemd/system', use: 'read' },
    { path: 'usr/lib/systemd/system', use: 'read' },
    { path: 'run/systemd/generator.late', use: 'read' },
  ],
  user: [
    { path: 'etc/systemd/user', use: 'written' },
    { path: 'run/systemd/user', use: 'written' },
    { path: 'usr/local/share/systemd/user', use: 'read' },
    { path: 'usr/share/systemd/user', use: 'read' },
    { path: 'usr/local/lib/systemd/user', use: 'read' },
    { path: 'usr/lib/systemd/user', use: 'read' },
  ],
};

/** Unit files with no manager: those for each user of this machine, or those of a system that does not run, in a folder. Nothing locks a tree, so make one call at a time. */
export class UnitFileTree<T extends TreeTarget> implements UnitFolder<
  TreeKind<T>
> {
  readonly target: T;
  readonly #options: SystemdOptions;

  constructor(target: T, options: SystemdOptions) {
    this.target = target;
    this.#options = options;
  }

  /** Rejects with a `RangeError` when a symlink leads a folder where systemctl looks for units out of the tree, when its symlinks go in a circle, or when it is behind more than 15 of them. In a written folder, where systemctl changes files, also when the symlink points at nothing, or is at the place of a `.wants`, `.requires` or `.upholds` folder. */
  async systemctl(
    args: readonly [verb: string, ...args: string[]],
    options?: CancelOptions,
  ): Promise<string> {
    await this.#checkInside();
    const { stdout } = await completeSystemdProgram(
      'systemctl',
      [...this.target, ...UNATTENDED, ...args],
      this.#options,
      {},
      options,
    );
    return stdout;
  }

  /** `/etc/systemd/system` below the root, or `/etc/systemd/user` for `--global`. With `runtime`, below `/run` of the root, which a boot empties. */
  async folder(options?: RuntimeOptions): Promise<AbsolutePath> {
    options?.signal?.throwIfAborted();
    const top = options?.runtime === true ? 'run' : 'etc';
    return this.#below(`${top}/systemd/${this.#kind}`);
  }

  /**
   * Writes each unit file whose bytes differ, and enables each unit that has an [Install] section. Nothing starts: no manager is there.
   *
   * It disables a changed unit before it writes, because `enable` leaves the symlinks of the old section. A template is only written, and its enabled instances follow its new section. What the tree has at the place of a file, or in a folder that systemd reads first, rejects before anything changes. A later failure is not rolled back: call it again, or `uninstall()`.
   *
   * An install that rejects can leave a changed unit of the call disabled, with its old file, also when the error names another unit. The next install that resolves enables it.
   */
  async install(
    files: readonly [UnitFile<TreeKind<T>>, ...UnitFile<TreeKind<T>>[]],
    options?: RuntimeOptions,
  ): Promise<void> {
    const texts = checkedTexts(files);
    const names = [...texts.keys()];
    await this.#checkRoot();
    const directory = await this.#directory(options);
    await checkReplaceable(this, names, directory, options);
    await checkFirst(
      this,
      names,
      directory,
      this.#foldersBefore(await this.folder(options)),
      options,
    );
    const changed: [name: UnitFileName, text: string][] = [];
    const linked: UnitFileName[] = [];
    const unreadable: UnitFileName[] = [];
    for (const [name, text] of texts) {
      const old = await directory.bytes(name);
      if (hasBytes(old, text)) continue;
      changed.push([name, text]);
      if (isTemplate(name)) continue;
      if (old === undefined) {
        const state = await this.#state(name, options);
        if (state === 'bad') unreadable.push(name);
        else if (hasLinks(state)) linked.push(name);
      } else if (hasInstallSection(old.toString())) linked.push(name);
    }

    await directory.removeDrafts(names);
    if (changed.length > 0) await directory.make();
    const broken = await this.#broken(linked, options);
    await this.#change(
      'disable',
      linked.filter((name) => !broken.has(name)),
      options,
    );
    options?.signal?.throwIfAborted();
    for (const [name, text] of changed)
      await directory.write(name, text, this.#options.clock);

    // Only now does systemctl read these files.
    const late = [...broken];
    for (const name of unreadable)
      if (hasLinks(await this.#state(name, options))) late.push(name);
    await this.#change('disable', late, options);

    // First the instances: `reenable` can take the symlinks of a unit of the
    // call, and `enable` gives them back.
    for (const template of names.filter(isTemplate)) {
      const { shared } = await this.#instances(directory, template, options);
      await this.#change('reenable', shared, options);
    }
    await this.#change(
      'enable',
      names.filter(
        (name) => !isTemplate(name) && hasInstallSection(texts.get(name) ?? ''),
      ),
      options,
    );
  }

  /**
   * Disables the units and removes their files. Drop-ins stay.
   *
   * A symlink or a mask of one of the names is somebody else's, and stays. But in the other folder of an install, a symlink that points at nothing or at itself, or that is behind more than 40 symlinks, counts as no file: the call can remove it, or reject (zukhruf #11075). A file of the same name that stays in the other folder of an install keeps its symlinks. A unit of the vendor that a file replaced is enabled or disabled again as the presets of the tree say.
   */
  async uninstall(
    names: readonly UnitFileName[],
    options?: RuntimeOptions,
  ): Promise<void> {
    const wanted = [...new Set(names)];
    const directory = await this.#directory(options);
    const installed = new Set(await directory.installed());
    const present = wanted.filter((name) => installed.has(name));
    const { persistent, runtime } = places(options);
    const elsewhere = options?.runtime === true ? persistent : runtime;
    const other = directory.beside(await this.folder(elsewhere));
    const gone = await other.without(present);

    const broken = await this.#broken(present, options);
    const here = await this.#linkedBy(directory, present, broken, options);
    // Somebody can enable a unit in the other folder by hand. With no file
    // there, that symlink would point at nothing.
    const there = await this.#linkedBy(other, gone, broken, elsewhere);
    await this.#change('disable', here.readable, options);
    await this.#change('disable', there.readable, elsewhere);
    options?.signal?.throwIfAborted();
    for (const name of present) await directory.remove(name);
    await directory.removeDrafts(wanted);
    for (const name of here.broken) await this.#removeLinks(name, options);
    for (const name of there.broken) await this.#removeLinks(name, elsewhere);
    await presetVendors(this, gone, options);
  }

  async installed(options?: RuntimeOptions): Promise<readonly UnitFileName[]> {
    const directory = await this.#directory(options);
    return directory.installed();
  }

  /** Writes each drop-in whose bytes differ, and enables nothing. */
  async installDropIns(
    files: readonly [DropIn<TreeKind<T>>, ...DropIn<TreeKind<T>>[]],
    options?: RuntimeOptions,
  ): Promise<void> {
    const texts = checkedDropIns(files);
    await this.#checkRoot();
    const folder = await this.#folderInside(options);
    // systemd says nothing about the one that it leaves out.
    for (const before of this.#foldersBefore(folder))
      await this.#dropIns(before).checkHidesNone(texts);
    await this.#dropIns(folder).write(texts, this.#options.clock);
  }

  /** Removes the drop-ins. Their folders stay, and so does a symlink, which is somebody else's. */
  async uninstallDropIns(
    ids: readonly DropInId[],
    options?: RuntimeOptions,
  ): Promise<void> {
    const folder = await this.#folderInside(options);
    // systemd reads no drop-in of another name, so there is nothing to remove.
    await this.#dropIns(folder).remove(ids.filter(isDropInId));
  }

  async installedDropIns(
    options?: RuntimeOptions,
  ): Promise<readonly DropInId[]> {
    return this.#dropIns(await this.#folderInside(options)).installed();
  }

  #dropIns(folder: AbsolutePath): TreeDropInFolders {
    return new TreeDropInFolders(folder, this.#root);
  }

  get #kind(): 'system' | 'user' {
    return this.target[0] === '--system' ? 'system' : 'user';
  }

  get #root(): string {
    const [, root]: readonly [string, string?] = this.target;
    return root === undefined
      ? '/'
      : posix.resolve(root.slice('--root='.length));
  }

  #below(path: string): AbsolutePath {
    return `/${posix.relative('/', posix.join(this.#root, path))}`;
  }

  /** Rejects when the root is not there, as `systemctl enable` does. An install would make it, and a misspelled path would get a tree of its own. */
  async #checkRoot(): Promise<void> {
    await permitted(realpath(this.#root));
  }

  async #checkInside(): Promise<void> {
    for (const { path, use } of SEARCHED[this.#kind]) {
      const folder = new TreeUnitDirectory(this.#below(path), this.#root);
      await (use === 'written' ? folder.checkWritable() : folder.checkInside());
    }
  }

  async #folderInside(options?: RuntimeOptions): Promise<AbsolutePath> {
    const folder = await this.folder(options);
    await this.#checkInside();
    return folder;
  }

  async #directory(options?: RuntimeOptions): Promise<UnitDirectory> {
    return new TreeUnitDirectory(await this.#folderInside(options), this.#root);
  }

  /** The folders whose files hide those in `folder`. */
  #foldersBefore(folder: AbsolutePath): readonly AbsolutePath[] {
    const folders = SEARCHED[this.#kind].map(({ path }) => this.#below(path));
    return folders.slice(0, folders.indexOf(folder));
  }

  /** The state of a unit whatever folder its file is in, also of an instance that shares the file of its template. `is-enabled` has no word for a file that systemctl cannot read, and fails. */
  async #state(
    name: UnitFileName,
    options?: CancelOptions,
  ): Promise<UnitFileSummary['state'] | undefined> {
    try {
      return await new UnitFiles(this).state(name, options);
    } catch (error) {
      if (error instanceof ProgramFailedError) return 'bad';
      throw error;
    }
  }

  /** The instances that a symlink enables: those with a file of their own, and those that share the file of the template. `list-unit-files` lists only files. */
  async #instances(
    directory: UnitDirectory,
    template: UnitFileName,
    options?: CancelOptions,
  ) {
    const linked = await directory.linkedInstances(template);
    if (linked.length === 0) return { own: [], shared: [] };
    const files = await new UnitFiles(this).list(linked, options);
    const hasOwnFile = (name: UnitFileName) =>
      files.some((file) => file.name === name);
    return {
      own: linked.filter(hasOwnFile),
      shared: linked.filter((name) => !hasOwnFile(name)),
    };
  }

  /** The names whose file systemctl cannot parse. It refuses to disable them, so an install and an uninstall do that when the file is gone. */
  async #broken(
    names: readonly UnitFileName[],
    options?: CancelOptions,
  ): Promise<ReadonlySet<UnitFileName>> {
    if (names.length === 0) return new Set();
    const files = await new UnitFiles(this).list(names, options);
    return new Set(
      names.filter((name) =>
        files.some((file) => file.name === name && file.state === 'bad'),
      ),
    );
  }

  async #removeLinks(
    name: UnitFileName,
    options?: RuntimeOptions,
  ): Promise<void> {
    try {
      await this.#change('disable', [name], options);
    } catch (error) {
      // There was no symlink.
      if (!(error instanceof UnitNotFoundError)) throw error;
    }
  }

  /** What to disable for the files of the names, apart for a file that is broken. `disable` of a template also takes the symlinks of an instance that has a file of its own, so with such a one it is each other instance. */
  async #linkedBy(
    directory: UnitDirectory,
    names: readonly UnitFileName[],
    broken: ReadonlySet<UnitFileName>,
    options?: CancelOptions,
  ) {
    const linked: Record<'readable' | 'broken', UnitFileName[]> = {
      readable: [],
      broken: [],
    };
    for (const name of names) {
      const units = linked[broken.has(name) ? 'broken' : 'readable'];
      if (!isTemplate(name)) {
        units.push(name);
        continue;
      }
      const { own, shared } = await this.#instances(directory, name, options);
      units.push(...(own.length === 0 ? [name] : shared));
    }
    return linked;
  }

  /** Runs a verb once for all names, and not at all for none. */
  async #change(
    verb: 'enable' | 'disable' | 'reenable',
    [first, ...rest]: readonly UnitFileName[],
    options?: RuntimeOptions,
  ): Promise<void> {
    if (first !== undefined)
      await new UnitFiles(this)[verb]([first, ...rest], options);
  }
}

/** Whether `disable` can have symlinks to remove that the [Install] section made. */
function hasLinks(state: UnitFileSummary['state'] | undefined): boolean {
  return (
    state === 'enabled' || state === 'enabled-runtime' || state === 'indirect'
  );
}
