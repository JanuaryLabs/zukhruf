import { chmod } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';

import type { UnitKeys } from './directives.generated.ts';
import { InvalidExpressionError, ProgramFailedError } from './errors.ts';
import { askManager } from './manager.ts';
import {
  type AbsolutePath,
  type UnitName,
  isAbsolutePath,
  isUnitName,
} from './names.ts';
import {
  type CancelOptions,
  type SystemdOptions,
  completeSystemdProgram,
} from './program.ts';
import { render } from './render.ts';
import type { ServiceName } from './service.ts';
import { type Columns, tableRows } from './table.ts';
import { type DropIn, type UnitFile, checkDropInName } from './unit-file.ts';
import {
  CalendarExpression,
  type ManagerKind,
  TimeSpanExpression,
} from './values.ts';

/** What is verified together, as one folder. No path can come twice. */
export interface VerifyInput {
  /** What systemd loads: a file, or the name of a unit that the machine has. */
  readonly units: readonly [UnitFile | UnitName, ...(UnitFile | UnitName)[]];
  /** At least one unit of `units` must read each one. */
  readonly dropIns?: readonly DropIn[];
}

/** One line of systemd. `about` says what the line itself names, and no more. */
export type Problem = { readonly message: string } & (
  | {
      readonly about: 'file';
      /** A file of the call: `a.service`, or `a.service.d/x.conf`. */
      readonly file: string;
      readonly line: number;
    }
  | {
      readonly about: 'machine file';
      readonly file: AbsolutePath;
      readonly line: number;
    }
  | {
      readonly about: 'unit';
      /** The real name: for an alias, that of the unit that it points at. `a@.service` is verified as `a@test_instance.service`. Can be another unit, such as a dependency. */
      readonly unit: UnitName;
    }
  /** The line starts with no place and no unit. The message can still name one. */
  | { readonly about: 'nothing' }
);

export interface SecurityReport {
  readonly exposure: number;
  readonly checks: readonly SecurityCheck[];
}

export type SecurityCheck = {
  readonly name: string;
  readonly description: string;
} & (
  | { readonly result: 'exposed'; readonly exposure: number }
  /** The service leaves nothing open here. */
  | { readonly result: 'safe' }
  /** The check does not apply to this service. */
  | { readonly result: 'not-applicable' }
);

export interface UnitStartup {
  readonly name: UnitName;
  /** After the start of the manager. On a machine that is no container, systemd counts the system manager from the start of the kernel. */
  readonly activating: Temporal.Duration;
  readonly took: Temporal.Duration;
}

/** The names in the folders of unit files. The order of both maps, and of the names of one unit, has no meaning: it differs from run to run. */
export interface UnitFileMap {
  /** Each name that a folder has, of a template too, and what it leads to. */
  readonly ids: ReadonlyMap<UnitName, UnitNameTarget>;
  /** Each unit or template that has a file, with every name that leads to it. Its own name is there only when a folder has it: an alias can lead to an instance that has only the file of its template. A masked unit, a loop of symlinks and a symlink to nothing are not here. */
  readonly aliases: ReadonlyMap<UnitName, readonly [UnitName, ...UnitName[]]>;
}

export type UnitNameTarget =
  /** The place in the folder. For a masked unit, and for a file that is linked from elsewhere, it is the path of the symlink. */
  | { readonly kind: 'file'; readonly path: AbsolutePath }
  /** The next name. It can be an alias too, and it can have no file. */
  | { readonly kind: 'alias'; readonly of: UnitName };

export interface ExitStatus {
  /** `-` for a code that systemd has no name for, and then the class is `-` too. */
  readonly name: string;
  readonly status: number;
  readonly class: string;
}

/** The program `systemd-analyze`. */
export class SystemdAnalyze {
  readonly #options: SystemdOptions;

  constructor(options: SystemdOptions) {
    this.#options = options;
  }

  /** The expression, when systemd accepts the text. This machine must know a time zone that is in it. */
  async calendar(
    text: string,
    options?: CancelOptions,
  ): Promise<CalendarExpression> {
    const stdout = await this.#evaluate('calendar', text, options);
    return new CalendarExpression(text, field(stdout, 'Normalized form'));
  }

  /** The next times of an expression. Fewer than `count` when no more come. systemd prints whole seconds, so a time loses its part of a second. */
  async elapses(
    expression: CalendarExpression,
    from: Temporal.Instant,
    count: number,
    options?: CancelOptions,
  ): Promise<readonly Temporal.Instant[]> {
    const microseconds = from.epochNanoseconds / 1000n;
    const fraction = String(microseconds % 1_000_000n).padStart(6, '0');
    const stdout = await this.#run(
      [
        `--iterations=${count}`,
        `--base-time=@${microseconds / 1_000_000n}.${fraction}`,
        'calendar',
        '--',
        expression.text,
      ],
      options,
    );
    return Array.from(
      stdout.matchAll(ELAPSE),
      ([, date = '', time = '', utcDate = date, utcTime = time]) =>
        Temporal.Instant.from(`${utcDate}T${utcTime}Z`),
    );
  }

  /** A span with more than one unit, such as `1h 30min`. */
  async timespan(
    text: string,
    options?: CancelOptions,
  ): Promise<TimeSpanExpression> {
    const stdout = await this.#evaluate('timespan', text, options);
    const microseconds = /^\d+$/.exec(field(stdout, 'us'));
    if (microseconds === null)
      throw new Error('systemd-analyze gave a field us that is no number');
    return new TimeSpanExpression(text, BigInt(microseconds[0]));
  }

  async timestamp(
    text: string,
    options?: CancelOptions,
  ): Promise<Temporal.Instant> {
    const stdout = await this.#evaluate('timestamp', text, options);
    // `@1767225600`, or `@1767225600.123456`.
    const time = /^@(\d+)(?:\.(\d{1,9}))?$/.exec(field(stdout, 'UNIX seconds'));
    if (time === null)
      throw new Error(
        'systemd-analyze gave a field UNIX seconds that is no number',
      );
    const [, seconds = '', fraction = ''] = time;
    return Temporal.Instant.fromEpochNanoseconds(
      BigInt(seconds + fraction.padEnd(9, '0')),
    );
  }

  /**
   * What systemd prints when it loads the units with the drop-ins, also about
   * other units and files of the machine. []: it loaded each unit, read each
   * file of the call and printed nothing. A unit whose own files, or a drop-in
   * of the machine for it, set `LogLevelMax=` below `warning` hides its messages
   * here, as it hides them from the journal: verify it without that key. A unit
   * that is nowhere is a problem too, and so is one that a generator makes: no
   * generator runs here. Rejects with a RangeError for a file of the call that
   * systemd does not read, and for the name of a unit with a `:` or a `/`, which
   * systemd-analyze reads as another unit, or with an escaped newline (`\x0a`).
   */
  async verify(
    runtimeScope: '--user' | '--system',
    { units, dropIns = [] }: VerifyInput,
    options?: CancelOptions,
  ): Promise<readonly Problem[]> {
    const files = filesByPath(units, dropIns);
    await using folder = await new TemporaryFiles().directory(
      'systemd-verify-',
      { parent: FOLDERS, files },
    );
    // With a umask of 0, systemd warns that everybody can write each file.
    for (const path of Object.keys(files))
      await chmod(join(folder.path, path), 0o644);
    const output = await captureOutput(
      completeSystemdProgram(
        'systemd-analyze',
        [
          '--no-pager',
          runtimeScope,
          '--man=no',
          '--recursive-errors=one',
          'verify',
          '--',
          // systemd takes the name from the path, and looks for the unit in this
          // folder first and then in those of the machine.
          ...units.map((unit) => join(folder.path, unitName(unit))),
        ],
        this.#options,
        {
          SYSTEMD_UNIT_PATH: unitPathWith(
            folder.path,
            this.#options.env['SYSTEMD_UNIT_PATH'],
          ),
          // On stdout, each unit with the files that systemd read for it.
          SYSTEMD_LOG_LEVEL: 'debug',
          // On stderr, the level before each line.
          SYSTEMD_LOG_TARGET: 'console-prefixed',
        },
        options,
      ),
    );
    const refusal = output instanceof ProgramFailedError ? output : undefined;
    const verification = new Verification(folder.path, output);
    // Such as "Failed to initialize manager": a user manager needs XDG_RUNTIME_DIR.
    if (!verification.cameToUnits)
      throw (
        refusal ??
        new Error(
          'systemd-analyze exited with code 0 and came to none of the units',
        )
      );
    const { problems, dumps } = verification;
    // A unit that systemd refuses has no dump, and is a problem already.
    if (
      dumps.length > units.length ||
      (refusal === undefined && dumps.length < units.length)
    )
      throw new Error(
        `systemd-analyze gave ${dumps.length} dumps that can be read, for ${units.length} units`,
      );
    if (dumps.length === units.length) {
      const unread = Object.keys(files).find(
        (path) => !verification.reads(path),
      );
      if (unread !== undefined)
        throw new RangeError(
          `systemd does not read ${JSON.stringify(unread)} in this call. A drop-in needs a unit of the call that reads it, and a file name that no other drop-in of that unit has. A template is read as its instance "test_instance", which can have a file of its own`,
        );
    }
    if (refusal !== undefined && problems.length === 0) throw refusal;
    return problems;
  }

  /** How open a service file leaves the system, 0 to 10, with each check. For a file that systemd refuses, `verify()` gives the reason. */
  async security(
    file: UnitFile & { readonly name: ServiceName },
    options?: CancelOptions,
  ): Promise<SecurityReport> {
    await using folder = await new TemporaryFiles().directory(
      'systemd-security-',
      { parent: FOLDERS, files: { [file.name]: file.text } },
    );
    const run = (...format: readonly string[]) =>
      this.#run(
        [
          ...format,
          '--offline=true',
          'security',
          '--',
          join(folder.path, file.name),
        ],
        options,
      );
    const rows = tableRows(
      'systemd-analyze',
      await run('--json=short'),
      SECURITY_COLUMNS,
    );
    // The JSON has no exposure of the whole service, and the sum of its checks is not it.
    const table = await run();
    const overall =
      /(?<![^\n])-> Overall exposure level for [^\n]*: ([\d.]+) /.exec(table);
    if (overall === null)
      throw new Error('systemd-analyze gave no overall exposure');
    return {
      exposure: Number(overall[1]),
      checks: rows.map(securityCheck),
    };
  }

  /** Whether the conditions and asserts of a [Unit] section hold on this machine now. */
  async conditions(
    checks: Pick<
      UnitKeys<ManagerKind>,
      Extract<keyof UnitKeys<ManagerKind>, `${'Condition' | 'Assert'}${string}`>
    >,
    options?: CancelOptions,
  ): Promise<boolean> {
    const [, ...lines] = render({ Unit: checks })
      .replace(/\n$/, '')
      .split('\n');
    try {
      await this.#run(['condition', '--', ...lines], options);
      return true;
    } catch (error) {
      // A condition that systemd does not know has the same exit code 1.
      if (
        error instanceof ProgramFailedError &&
        /(?<![^\n])(?:Conditions|Asserts) failed\.(?![^\n])/.test(error.stderr)
      )
        return false;
      throw error;
    }
  }

  /** The folders of unit files that this environment gives. A running manager can have others: ask its `UnitPath`. */
  async unitPaths(
    runtimeScope: '--user' | '--system' | '--global',
    options?: CancelOptions,
  ): Promise<readonly AbsolutePath[]> {
    const stdout = await this.#run([runtimeScope, 'unit-paths'], options);
    // A path can end in a space or a U+2028, which `trimEnd()` cuts off.
    return stdout
      .replace(/\n$/, '')
      .split('\n')
      .map((path, index) => {
        if (isAbsolutePath(path)) return path;
        throw new Error(
          `systemd-analyze gave line ${index}, which is no absolute path`,
        );
      });
  }

  /** The files and the aliases in the folders of `unitPaths()`. systemd leaves out a symlink that it refuses, such as one from a socket to a service. */
  async unitFiles(
    runtimeScope: '--user' | '--system',
    options?: CancelOptions,
  ): Promise<UnitFileMap> {
    const stdout = await this.#run([runtimeScope, 'unit-files'], options);
    const ids = new Map<UnitName, UnitNameTarget>();
    const aliases = new Map<UnitName, readonly [UnitName, ...UnitName[]]>();
    // Folders with no unit file give no line.
    const lines = stdout === '' ? [] : stdout.replace(/\n$/, '').split('\n');
    for (const [index, line] of lines.entries()) {
      const [, id, to = ''] = /^ids: (\S+) → (.+)$/s.exec(line) ?? [];
      const [, unit, names = ''] = /^aliases: (\S+) ← (.+)$/.exec(line) ?? [];
      const target = unitNameTarget(to);
      const [first, ...others] = names.split(', ');
      if (isUnitName(id) && target !== undefined) ids.set(id, target);
      else if (
        isUnitName(unit) &&
        isUnitName(first) &&
        others.every(isUnitName)
      )
        aliases.set(unit, [first, ...others]);
      else
        throw new Error(
          `systemd-analyze gave line ${index}, which has no file and no aliases of a unit`,
        );
    }
    return { ids, aliases };
  }

  /** A configuration file of systemd with its drop-ins, such as `systemd/system.conf`. For a file that is not there systemd gives a comment that says so. */
  async catConfig(name: string, options?: CancelOptions): Promise<string> {
    return await this.#run(['cat-config', '--', name], options);
  }

  /** When each unit became active in the last start of the manager. Rejects while the manager still starts. */
  async startup(
    runtimeScope: '--user' | '--system',
    options?: CancelOptions,
  ): Promise<readonly UnitStartup[]> {
    const stdout = await this.#ask(
      runtimeScope,
      ['--json=short', '--no-legend', 'plot'],
      options,
    );
    return tableRows('systemd-analyze', stdout, STARTUP_COLUMNS).map((row) => ({
      name: row.name,
      activating: Temporal.Duration.from({ microseconds: row.activating }),
      took: Temporal.Duration.from({ microseconds: row.time }),
    }));
  }

  /** What a service keeps in its file descriptor store. Rejects for a service that is not loaded, or that has no store. */
  async fileDescriptors(
    runtimeScope: '--user' | '--system',
    name: ServiceName,
    options?: CancelOptions,
  ): Promise<readonly Readonly<Record<string, unknown>>[]> {
    const stdout = await this.#ask(
      runtimeScope,
      ['--json=short', 'fdstore', '--', name],
      options,
    );
    // Its columns are the caller's to read.
    return tableRows<Readonly<Record<string, unknown>>>(
      'systemd-analyze',
      stdout,
      {},
    );
  }

  /** The members of a set, such as `@system-service`, on this machine. A member can be a set too, such as `@aio`. */
  async systemCalls(
    set: `@${string}`,
    options?: CancelOptions,
  ): Promise<readonly string[]> {
    return members(await this.#run(['syscall-filter', '--', set], options));
  }

  async fileSystems(
    set: `@${string}`,
    options?: CancelOptions,
  ): Promise<readonly string[]> {
    return members(await this.#run(['filesystems', '--', set], options));
  }

  /** The name and the class of an exit code, such as 203: EXEC. */
  async exitStatus(code: number, options?: CancelOptions): Promise<ExitStatus> {
    const stdout = await this.#run(
      ['--json=short', 'exit-status', '--', String(code)],
      options,
    );
    const [status] = tableRows('systemd-analyze', stdout, EXIT_STATUS_COLUMNS);
    if (status === undefined)
      throw new Error(`systemd-analyze gave no row for the exit code ${code}`);
    return status;
  }

  /** Runs a verb that reaches a manager. */
  async #ask(
    runtimeScope: '--user' | '--system',
    args: readonly string[],
    options?: CancelOptions,
  ): Promise<string> {
    return await askManager(
      'systemd-analyze',
      [runtimeScope],
      ['--no-pager', ...args],
      this.#options,
      options,
    );
  }

  async #evaluate(
    verb: 'calendar' | 'timespan' | 'timestamp',
    text: string,
    options?: CancelOptions,
  ): Promise<string> {
    try {
      return await this.#run([verb, '--', text], options);
    } catch (error) {
      if (error instanceof ProgramFailedError)
        throw new InvalidExpressionError(text, error);
      throw error;
    }
  }

  /** Runs a verb that reaches no manager. */
  async #run(
    args: readonly string[],
    options?: CancelOptions,
  ): Promise<string> {
    const { stdout } = await completeSystemdProgram(
      'systemd-analyze',
      ['--no-pager', ...args],
      this.#options,
      {},
      options,
    );
    return stdout;
  }
}

/** Not `os.tmpdir()`: systemd-analyze splits its arguments and its unit path at each `:`, which TMPDIR can hold, and then reads other files. It makes a folder of its own in /tmp whatever TMPDIR says, so /tmp is there. */
const FOLDERS = '/tmp';

/** The value of SYSTEMD_UNIT_PATH that puts a folder before what the variable gave, as `verify_set_unit_path()` of analyze-verify-util.c. That function adds the folder only for a unit file in it, not for a drop-in alone. */
function unitPathWith(folder: string, unitPath: string | undefined): string {
  // An empty value is no folder at all, and an end in `:` adds those of systemd.
  if (unitPath === '') return folder;
  if (unitPath === undefined || unitPath === ':') return `${folder}:`;
  return `${folder}:${unitPath}`;
}

/** What the program wrote, also when it refused something: the error has the same two fields. */
async function captureOutput(
  run: ReturnType<typeof completeSystemdProgram>,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  try {
    return await run;
  } catch (error) {
    if (error instanceof ProgramFailedError) return error;
    throw error;
  }
}

function unitName(unit: UnitFile | UnitName): UnitName {
  return typeof unit === 'string' ? unit : unit.name;
}

function filesByPath(
  units: VerifyInput['units'],
  dropIns: readonly DropIn[],
): Readonly<Record<string, string>> {
  const files = new Map<string, string>();
  const add = (path: string, text: string) => {
    if (files.has(path))
      throw new RangeError(
        `Two files have the path ${JSON.stringify(path)}, and systemd reads one`,
      );
    files.set(path, text);
  };
  for (const unit of units) {
    const name = unitName(unit);
    // `%I` gives an escaped newline of the name as a real one, and a value with it then looks like a line of the dump.
    if (/[/:]|\\x0a/i.test(name))
      throw new RangeError(
        `systemd-analyze cannot verify ${JSON.stringify(name)}: it reads a ":" as the start of an alias, a "/" as the end of a folder, and "\\x0a" as a newline`,
      );
    if (typeof unit !== 'string') add(name, unit.text);
  }
  for (const dropIn of dropIns) {
    checkDropInName(dropIn.name);
    add(`${dropIn.unit}.d/${dropIn.name}`, dropIn.text);
  }
  return Object.fromEntries(files);
}

/** What `verify` prints about the units of a folder, with `SYSTEMD_LOG_LEVEL=debug` and `SYSTEMD_LOG_TARGET=console-prefixed`. */
class Verification {
  readonly #folder: string;
  readonly #stdout: string;
  readonly #stderr: string;

  constructor(
    folder: string,
    { stdout, stderr }: { readonly stdout: string; readonly stderr: string },
  ) {
    this.#folder = `${folder}/`;
    this.#stdout = stdout;
    this.#stderr = stderr;
  }

  /** systemd names each path before it loads the unit. It reads no file of the call before it writes this line, so no file can write it. */
  get cameToUnits(): boolean {
    return this.#stderr.includes(`Handling ${this.#folder}`);
  }

  /**
   * The start of the dump of each unit that loaded: up to `StopWhenUnneeded`,
   * which comes after all paths. That is the order of `unit_dump()` of systemd,
   * seen on 259 and 263. The fields of the type come later, and a value there,
   * such as one of `Environment=`, can hold a newline and then a text that looks
   * like a path or like the start of a dump. A `Description=` can hold a U+2028,
   * at which `.` and the flag `m` see the end of a line.
   */
  get dumps(): readonly string[] {
    return Array.from(
      this.#stdout.matchAll(
        /(?<![^\n])\t-> Unit [^\n]+:\n((?:\t\t(?!StopWhenUnneeded: )[^\n]*\n)+)\t\tStopWhenUnneeded: /g,
      ),
      ([, paths = '']) => paths,
    );
  }

  /**
   * Whether systemd read a file of the call for a unit of the call. This finds
   * a file that systemd leaves out: a drop-in for a unit that nothing in the
   * call names, or a file that another one shadows. It is no defense against a
   * text that is written to deceive it.
   */
  reads(path: string): boolean {
    const file = this.#folder + path;
    return this.dumps.some((dump) => {
      const lines = dump.split('\n');
      return (
        lines.includes(`\t\tFragment Path: ${file}`) ||
        lines.includes(`\t\tDropIn Path: ${file}`)
      );
    });
  }

  /** Each line that systemd prints when nobody sets a level. It says a line again for each unit that reads the same drop-in. */
  get problems(): readonly Problem[] {
    const lines = new Set(
      this.#stderr.split('\n').filter((line) => line !== ''),
    );
    return Array.from(lines).flatMap((line) => {
      // `<28>` is the facility 24 with the level 4. The level 7 is debug.
      const [, priority, text = line] = /^<(\d+)>(.*)$/s.exec(line) ?? [];
      return Number(priority) % 8 === 7 ? [] : [this.#problem(text)];
    });
  }

  /** By the shape of the line alone. A value of a file can make a line of any shape, so no words are read. */
  #problem(text: string): Problem {
    const [, path = '', line, message = ''] =
      /^(\/.*?):(\d+): (.*)$/s.exec(text) ?? [];
    if (isAbsolutePath(path)) {
      const place = { line: Number(line), message };
      return path.startsWith(this.#folder)
        ? { about: 'file', file: path.slice(this.#folder.length), ...place }
        : { about: 'machine file', file: path, ...place };
    }
    const [, unit, words = ''] = /^(\S+): (.*)$/s.exec(text) ?? [];
    return isUnitName(unit)
      ? { about: 'unit', unit, message: words.replaceAll(this.#folder, '') }
      : { about: 'nothing', message: text.replaceAll(this.#folder, '') };
  }
}

function unitNameTarget(text: string): UnitNameTarget | undefined {
  // The path of a unit file ends as the name of a unit does.
  if (isAbsolutePath(text)) return { kind: 'file', path: text };
  if (isUnitName(text)) return { kind: 'alias', of: text };
  return undefined;
}

/** An object of `security --json=short`. */
interface SecurityRow {
  name: string;
  description: string;
  /** null: the check does not apply. true: nothing is open. */
  set: boolean | null;
  /** A number as text. null unless `set` is false. */
  exposure: string | null;
}

function securityCheck(
  { name, description, set, exposure }: SecurityRow,
  index: number,
): SecurityCheck {
  if (set === null) return { name, description, result: 'not-applicable' };
  if (set) return { name, description, result: 'safe' };
  if (exposure === null)
    throw new Error(`systemd-analyze gave row ${index} with no exposure`);
  return { name, description, result: 'exposed', exposure: Number(exposure) };
}

/** An object of `plot --json=short`. The times are microseconds. */
interface StartupRow {
  name: UnitName;
  activating: number;
  time: number;
}

/** Each member has a line of its own, with four spaces before it. A file system has its magic number after its name. */
function members(stdout: string): readonly string[] {
  return Array.from(stdout.matchAll(/(?<![^\n]) {4}[^\s#]\S*/g), ([line]) =>
    line.trimStart(),
  );
}

/** The text after the name of a field, such as `Normalized form: `. */
function field(stdout: string, name: string): string {
  const line = stdout
    .split('\n')
    .map((text) => text.trimStart())
    .find((text) => text.startsWith(`${name}: `));
  if (line === undefined) throw new Error(`systemd-analyze gave no ${name}`);
  return line.slice(`${name}: `.length);
}

/** A time of `calendar`: its date and its time, and both in UTC when the clock of the machine is not in UTC. */
const ELAPSE =
  /(?<![^\n]) *(?:Next elapse|Iteration #\d+): \w+ (\S+) (\S+) [^\n]*\n(?: *\(in UTC\): \w+ (\S+) (\S+) UTC\n)?/g;

const SECURITY_COLUMNS: Columns<SecurityRow> = {
  name: (value) => typeof value === 'string',
  description: (value) => typeof value === 'string',
  set: (value) => value === null || typeof value === 'boolean',
  exposure: (value) => value === null || typeof value === 'string',
};

const STARTUP_COLUMNS: Columns<StartupRow> = {
  name: isUnitName,
  activating: (value) => typeof value === 'number',
  time: (value) => typeof value === 'number',
};

const EXIT_STATUS_COLUMNS: Columns<ExitStatus> = {
  name: (value) => typeof value === 'string',
  status: (value) => typeof value === 'number',
  class: (value) => typeof value === 'string',
};
