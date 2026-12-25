import { posix } from 'node:path';

import {
  type ProgramError,
  ProgramFailedError,
  UnitMaskedError,
  UnitNotFoundError,
  isAnswer,
} from './errors.ts';
import type { Systemctl } from './manager.ts';
import {
  type AbsolutePath,
  type UnitName,
  type UnitType,
  isUnitName,
} from './names.ts';
import type { CancelOptions } from './program.ts';
import { UNIT_FILE_STATES } from './states.ts';
import { type Columns, isWord, tableRows } from './table.ts';
import { runtimeFlags } from './unit.ts';

/** No file of a scope can be installed: systemd.scope(5). A running one has a transient file. */
export type UnitFileName = UnitName<Exclude<UnitType, 'scope'>>;
export type TargetName = UnitName<'target'>;

/** Absent: the change stays after a reboot. */
export interface RuntimeOptions extends CancelOptions {
  /** `--runtime`: the change is in /run, and is gone after a reboot. */
  runtime?: true;
}

export interface LinkOptions extends RuntimeOptions {
  /** `--force`: replaces a symlink that is in the way. */
  force?: true;
}

export interface PresetOptions extends LinkOptions {
  /** Absent: both. */
  only?: 'enable' | 'disable';
}

export interface UnitFileSummary {
  readonly name: UnitName;
  /** `bad`: systemd could not read the state, such as for a symlink loop or a file that does not parse. */
  readonly state: UnitFileState | 'bad';
  /** undefined: the state is `static`, `alias`, `generated` or `transient`. systemctl shows no preset for these, also when the file has an [Install] section. */
  readonly preset: 'enabled' | 'disabled' | 'ignored' | undefined;
}

/** A word of `is-enabled`. */
export type UnitFileState =
  | 'enabled'
  | 'enabled-runtime'
  | 'linked'
  | 'linked-runtime'
  | 'alias'
  | 'masked'
  | 'masked-runtime'
  | 'static'
  | 'indirect'
  | 'disabled'
  | 'generated'
  | 'transient';

type FileNames = readonly [UnitFileName, ...UnitFileName[]];

/** The symlinks between unit files. They need no manager. */
export class UnitFiles {
  readonly #place: Systemctl;

  constructor(place: Systemctl) {
    this.#place = place;
  }

  /** `list-unit-files`. A pattern that fits nothing gives []. */
  async list(
    patterns: readonly string[],
    options?: CancelOptions,
  ): Promise<readonly UnitFileSummary[]> {
    const stdout = await this.#answer(
      ['list-unit-files', '--output=json', '--', ...patterns],
      options,
    );
    return tableRows('systemctl', stdout, UNIT_FILE_COLUMNS).map((row) => ({
      name: row.unit_file,
      state: row.state,
      preset: row.preset ?? undefined,
    }));
  }

  /** `is-enabled`. undefined: no such file, also for a symlink to a file that is not there. A file that is `bad` in `list()` for another reason rejects, because `is-enabled` prints no word for it. */
  async state(
    name: UnitName,
    options?: CancelOptions,
  ): Promise<UnitFileState | undefined> {
    const word = (
      await this.#answer(['is-enabled', '--', name], options)
    ).trimEnd();
    if (word === 'not-found') return undefined;
    if (!isWord(UNIT_FILE_STATES, word))
      throw new Error(
        `systemctl gave an unknown word for is-enabled of ${name}`,
      );
    return word;
  }

  /** `enable`: makes the symlinks of [Install]. Starts nothing. */
  async enable(names: FileNames, options?: LinkOptions): Promise<void> {
    await this.#change('enable', 'stops', linkFlags(options), names, options);
  }

  /** `disable`: removes the symlinks. Stops nothing. A symlink that the vendor ships stays: systemd 263 masks it, and 259 does nothing. Resolves when one name of the call changed something or is masked, also when another name has no file, and nothing says so. Give one name in each call to know. */
  async disable(names: FileNames, options?: RuntimeOptions): Promise<void> {
    await this.#change(
      'disable',
      'ignored',
      runtimeFlags(options),
      names,
      options,
    );
  }

  /** `reenable`: for a file whose [Install] changed. When it rejects, the units of the call can be disabled. */
  async reenable(names: FileNames, options?: LinkOptions): Promise<void> {
    await this.#change(
      'reenable',
      'stops after a missing file',
      linkFlags(options),
      names,
      options,
    );
  }

  /** `mask`: nothing can start the unit. systemctl refuses it while a file of that name is in the folder, as an installed one is. With `runtime`, a file in /etc or ~/.config still wins: the call resolves, and the unit starts. */
  async mask(names: FileNames, options?: LinkOptions): Promise<void> {
    await this.#run('mask', linkFlags(options), names, options);
  }

  async unmask(names: FileNames, options?: RuntimeOptions): Promise<void> {
    await this.#run('unmask', runtimeFlags(options), names, options);
  }

  /** `link`: a file outside the folders of systemd becomes a linked unit file, by a symlink to it. A mask in the folder of the symlink rejects, and `force` replaces it. When the call failed for another reason and the name has a mask, also one that the vendor ships in another folder, the error is a UnitMaskedError too: `stderr` says what stopped the call. */
  async link(
    files: readonly [AbsolutePath, ...AbsolutePath[]],
    options?: LinkOptions,
  ): Promise<void> {
    try {
      await this.#run('link', linkFlags(options), files, options);
    } catch (error) {
      // As in `#change()`. And `--force` replaces a mask, so a mask is never why that call failed.
      if (
        !(error instanceof ProgramFailedError) ||
        isAnswer(error) ||
        options?.force
      )
        throw error;
      // `is-enabled` gives this word also for a mask that the vendor ships in
      // another folder, and that one is not in the way.
      const inTheWay = options?.runtime ? 'masked-runtime' : 'masked';
      for (const file of files) {
        const name = posix.basename(file);
        if (
          isUnitName(name) &&
          (await this.#stateAfter(name, options)) === inTheWay
        )
          throw new UnitMaskedError(error, name);
      }
      throw error;
    }
  }

  /** `preset`: enables or disables, as the policy of the machine says. Several names resolve as with `disable()`. With `only: 'disable'` it rejects for a mask. */
  async preset(names: FileNames, options?: PresetOptions): Promise<void> {
    await this.#change(
      'preset',
      options?.only === 'disable' ? 'stops' : 'ignored',
      presetFlags(options),
      names,
      options,
    );
  }

  /** `preset-all`. Rejects when it changed nothing and skipped a unit, or when one file stops it, such as a symlink loop. `stderr` names the first unit that it skipped, which can be a transient one and not the cause. */
  async presetAll(options?: PresetOptions): Promise<void> {
    await this.#place.systemctl(
      ['preset-all', ...presetFlags(options)],
      options,
    );
  }

  /** `revert`: the unit as its vendor ships it. Deletes each drop-in, also those of `setProperties()`, each unit file that hides the one of the vendor, and each mask. A unit with no vendor loses only its drop-ins, and keeps its file or its mask: `unmask()` removes that. */
  async revert(names: FileNames, options?: CancelOptions): Promise<void> {
    await this.#run('revert', [], names, options);
  }

  async addWants(
    target: TargetName,
    names: FileNames,
    options?: LinkOptions,
  ): Promise<void> {
    await this.#change(
      'add-wants',
      'stops',
      linkFlags(options),
      [target, ...names],
      options,
    );
  }

  async addRequires(
    target: TargetName,
    names: FileNames,
    options?: LinkOptions,
  ): Promise<void> {
    await this.#change(
      'add-requires',
      'stops',
      linkFlags(options),
      [target, ...names],
      options,
    );
  }

  /** `get-default`: the target that a boot starts. */
  async defaultTarget(options?: CancelOptions): Promise<TargetName> {
    const name = (
      await this.#place.systemctl(['get-default'], options)
    ).trimEnd();
    if (!isTargetName(name))
      throw new Error('systemctl gave no name of a target for get-default');
    return name;
  }

  /** `set-default`: always replaces the old symlink, and the new one stays after a reboot. systemctl ignores `--force` and `--runtime` here. */
  async setDefaultTarget(
    name: TargetName,
    options?: CancelOptions,
  ): Promise<void> {
    await this.#change('set-default', 'stops', [], [name], options);
  }

  async #run(
    verb: string,
    flags: readonly string[],
    names: readonly string[],
    options?: CancelOptions,
  ): Promise<void> {
    await this.#place.systemctl([verb, ...flags, '--', ...names], options);
  }

  /** Runs a verb that needs a file of each name, and asks which name has none, or a mask. */
  async #change(
    verb: ChangeVerb,
    mask: MaskEffect,
    flags: readonly string[],
    names: FileNames,
    options?: CancelOptions,
  ): Promise<void> {
    try {
      await this.#run(verb, flags, names, options);
    } catch (error) {
      // As for a handle: after an answer, no name is asked about.
      if (!(error instanceof ProgramFailedError) || isAnswer(error))
        throw error;
      throw await this.#reason(error, mask, names, options);
    }
  }

  /** The error that names the unit which stopped the verb, or the failure itself. */
  async #reason(
    failure: ProgramFailedError,
    mask: MaskEffect,
    names: FileNames,
    options?: CancelOptions,
  ): Promise<ProgramError> {
    const masked: UnitFileName[] = [];
    for (const name of names) {
      const state = await this.#stateAfter(name, options);
      if (state === undefined) return new UnitNotFoundError(failure, name);
      if (mask === 'ignored' || !isMasked(state)) continue;
      if (mask === 'stops') return new UnitMaskedError(failure, name);
      masked.push(name);
    }
    const [first] = masked;
    return first === undefined ? failure : new UnitMaskedError(failure, first);
  }

  /** The state of a file after a verb failed. `bad`: `is-enabled` has no word for it. */
  async #stateAfter(
    name: UnitName,
    options?: CancelOptions,
  ): Promise<UnitFileSummary['state'] | undefined> {
    try {
      return await this.state(name, options);
    } catch (error) {
      if (error instanceof ProgramFailedError) return 'bad';
      throw error;
    }
  }

  /** The stdout of a question. An answer can come with a code that is not 0: 1 for `disabled` and for an empty list, 4 for `not-found`. */
  async #answer(
    args: readonly [verb: string, ...args: string[]],
    options?: CancelOptions,
  ): Promise<string> {
    try {
      return await this.#place.systemctl(args, options);
    } catch (error) {
      if (error instanceof ProgramFailedError && error.stdout !== '')
        return error.stdout;
      throw error;
    }
  }
}

type ChangeVerb =
  | 'enable'
  | 'disable'
  | 'reenable'
  | 'preset'
  | 'add-wants'
  | 'add-requires'
  | 'set-default';

/**
 * What a verb does at a masked name.
 * `ignored`: systemctl writes "is masked, ignoring", so a mask is never why the verb failed. True of `disable`, and of `preset` in each mode but `disable-only`.
 * `stops`: the verb stops at the first name that is masked or has no file.
 * `stops after a missing file`: `reenable` disables first, and that step ignores a mask but not a missing file.
 */
type MaskEffect = 'ignored' | 'stops' | 'stops after a missing file';

function isMasked(state: UnitFileSummary['state']): boolean {
  return state === 'masked' || state === 'masked-runtime';
}

function linkFlags(options?: LinkOptions): readonly string[] {
  return [...runtimeFlags(options), ...(options?.force ? ['--force'] : [])];
}

function presetFlags(options?: PresetOptions): readonly string[] {
  return [
    ...linkFlags(options),
    ...(options?.only === undefined
      ? []
      : [`--preset-mode=${options.only}-only`]),
  ];
}

/** An object of `list-unit-files --output=json`. */
interface UnitFileRow {
  unit_file: UnitName;
  state: UnitFileSummary['state'];
  preset: 'enabled' | 'disabled' | 'ignored' | null;
}

const PRESETS = {
  enabled: true,
  disabled: true,
  ignored: true,
} as const satisfies Record<NonNullable<UnitFileRow['preset']>, true>;

function isTargetName(value: string): value is TargetName {
  return value.endsWith('.target');
}

const UNIT_FILE_COLUMNS: Columns<UnitFileRow> = {
  unit_file: isUnitName,
  state: (value) => value === 'bad' || isWord(UNIT_FILE_STATES, value),
  preset: (value) => value === null || isWord(PRESETS, value),
};
