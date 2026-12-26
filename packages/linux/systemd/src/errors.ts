import { posix } from 'node:path';

import { ErrorScope } from '@zukhruf/errors';

import type { Connection, OwnConnection } from './manager.ts';
import type { AbsolutePath, UnitName } from './names.ts';
import type { DropInId } from './unit-file.ts';
import type { UnitFileName } from './unit-files.ts';

const errors = new ErrorScope('@zukhruf/systemd');

/** What a program of systemd did before it exited with a code that is not 0. */
export type ProgramExit = Pick<
  ProgramError,
  'program' | 'args' | 'exitCode' | 'stdout' | 'stderr'
>;

/** What of the caller a program can quote on stderr, so that no message has its words. systemd-analyze reads whole files and texts, and the other three read values: "Failed to parse MemoryMax= value '…'", "Invalid x-systemd.device-bound= option: …". */
export function quotedText(
  call: ProgramCall,
): 'the files' | 'the values' | undefined {
  if (call.program === 'systemd-analyze') return 'the files';
  return call.program === 'systemd-run' ||
    call.program === 'systemd-mount' ||
    calledVerb(call) === 'systemctl set-property'
    ? 'the values'
    : undefined;
}

type ProgramCall = Pick<ProgramExit, 'program' | 'args'>;

/** The program and its verb, such as `systemctl start`. Only options come before the verb. */
function calledVerb({ program, args }: ProgramCall): string {
  return [program, args.find((arg) => !arg.startsWith('-'))].join(' ');
}

/** The verbs that take `<name>=<value>`. `unset-environment` takes a name alone too. */
const SETTING_VERBS: ReadonlySet<string> = new Set([
  'systemctl set-environment',
  'systemctl set-property',
  'systemctl unset-environment',
  'systemd-analyze condition',
]);

/** The arguments of a program with no value of a setting: a host that logs an error whole would log it. `TOKEN` is left of `TOKEN=x`, `--property=MemoryMax` of `--property=MemoryMax=1G`, and `--options` of `--options=ro`. The arguments of systemd-run end at the `--` in front of the words of the command, which are left out. */
function withoutValues(call: ProgramCall): readonly string[] {
  const { program, args } = call;
  if (program === 'busctl') return withoutDescription(args);
  const end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end + 1);
  const operands = end === -1 ? [] : args.slice(end + 1);
  if (program === 'systemd-run' || program === 'systemd-mount') {
    const names = options.map((option) =>
      option.replace(
        /^(--(?:(?:[a-z]+-)?property=[^=]*|options|type|timeout-idle-sec))=.*$/s,
        '$1',
      ),
    );
    // The source and the folder of a mount name it.
    return program === 'systemd-run' ? names : [...names, ...operands];
  }
  if (!SETTING_VERBS.has(calledVerb(call))) return args;
  const name = (operand: string) => operand.replace(/=.*$/s, '');
  // A caller of `Manager.systemctl()` can leave out the `--`.
  return [
    ...options.map((arg) => (arg.startsWith('-') ? arg : name(arg))),
    ...operands.map(name),
  ];
}

/** `Description s` is left of `Description s <text>` in the `StartTransientUnit` call of `Busctl.scope()`. Its other properties name processes and a slice. */
function withoutDescription(args: readonly string[]): readonly string[] {
  const name = args.indexOf('Description');
  return name === -1 ? args : args.toSpliced(name + 2, 1);
}

/** The end of a message. A host prints it, and stdout can hold a journal with secrets, so it has the words of stderr only. */
function spokenWords(exit: ProgramExit): string {
  const words = exit.stderr.trim();
  if (words === '') return '';
  const quoted = quotedText(exit);
  return quoted === undefined
    ? `: ${words}`
    : `. Its words are in stderr, and they can quote ${quoted}`;
}

/** Each error of the package. A family of `@zukhruf/errors`: never thrown itself. */
export abstract class SystemdError extends Error {
  abstract override readonly name:
    | ProgramError['name']
    | 'PermissionDeniedError'
    | 'SystemdUnavailableError'
    | 'InvalidExpressionError'
    | 'UnitLinkedError'
    | 'DropInLinkedError'
    | 'UnitShadowedError'
    | 'DropInShadowedError'
    | 'CallerUnitError'
    | 'ProcessesNotMovedError'
    | 'ClientSideInstallError';
  static {
    errors.brandFamily(this, 'SystemdError');
  }
}

/** A program of systemd exited with a code that is not 0. A family of `@zukhruf/errors` too. */
export abstract class ProgramError extends SystemdError {
  abstract override readonly name:
    | 'ProgramFailedError'
    | 'UnitNotFoundError'
    | 'UnitRefusedError'
    | 'UnitMaskedError'
    | 'ManagerUnavailableError';
  static {
    errors.brandFamily(this, 'ProgramError');
  }
  readonly program:
    | 'systemctl'
    | 'systemd-run'
    | 'systemd-mount'
    | 'systemd-analyze'
    | 'loginctl'
    | 'busctl';
  /** For `set-environment`, `unset-environment`, `set-property`, `systemd-analyze condition`, systemd-run, systemd-mount and busctl: with the name of each setting and without its value, and without the words of the command that systemd-run starts. */
  readonly args: readonly string[];
  readonly exitCode: number;
  /** An answer can come with a code that is not 0, such as `disabled` of `is-enabled`. */
  readonly stdout: string;
  readonly stderr: string;

  constructor(message: string, exit: ProgramExit) {
    super(message);
    this.program = exit.program;
    // Those of an error have no value already, and a second cut would take a word that is none.
    this.args = exit instanceof ProgramError ? exit.args : withoutValues(exit);
    this.exitCode = exit.exitCode;
    this.stdout = exit.stdout;
    this.stderr = exit.stderr;
  }
}

/** Each failure that no other class names, also a job that failed, and a code that is an answer. */
export class ProgramFailedError extends ProgramError {
  override readonly name = 'ProgramFailedError';
  static {
    errors.brandOperational(this, 'ProgramFailedError');
  }

  constructor(exit: ProgramExit) {
    const words = spokenWords(exit);
    super(
      `${exit.program} exited with code ${exit.exitCode}${words === '' ? ' and wrote no text to stderr' : words}`,
      exit,
    );
  }
}

/** Whether a failure of systemctl is an answer, and nothing to explain: systemctl gives the code and writes nothing to stderr. For systemctl only (ADR 0016, question 3). */
export function isAnswer(failure: ProgramFailedError): boolean {
  return failure.stderr === '';
}

/** The manager has no unit with this name. */
export class UnitNotFoundError extends ProgramError {
  override readonly name = 'UnitNotFoundError';
  static {
    errors.brandOperational(this, 'UnitNotFoundError');
  }
  readonly unit: UnitName;

  constructor(exit: ProgramExit, unit: UnitName) {
    super(`${exit.program} has no unit ${unit}${spokenWords(exit)}`, exit);
    this.unit = unit;
  }
}

/** The manager read the unit file and refuses it. */
export class UnitRefusedError extends ProgramError {
  override readonly name = 'UnitRefusedError';
  static {
    errors.brandOperational(this, 'UnitRefusedError');
  }
  readonly unit: UnitName;
  /** Why, in the words of systemd. The message does not have it, because it comes from stdout. */
  readonly loadError: string;

  constructor(exit: ProgramExit, unit: UnitName, loadError: string) {
    super(
      `${exit.program} finds that the manager refuses ${unit}${spokenWords(exit)}`,
      exit,
    );
    this.unit = unit;
    this.loadError = loadError;
  }
}

/** Somebody masked the unit, so nothing can start it, and an install does not write over the mask. */
export class UnitMaskedError extends ProgramError {
  override readonly name = 'UnitMaskedError';
  static {
    errors.brandOperational(this, 'UnitMaskedError');
  }
  readonly unit: UnitName;

  constructor(exit: ProgramExit, unit: UnitName) {
    super(`${exit.program} finds a mask on ${unit}${spokenWords(exit)}`, exit);
    this.unit = unit;
  }
}

/** A symlink has the name of the unit in the folder, as `systemctl link`, an `Alias=` or home-manager make one. An install does not write over it. `UnitFiles.disable()` removes one of systemctl. */
export class UnitLinkedError extends SystemdError {
  override readonly name = 'UnitLinkedError';
  static {
    errors.brandOperational(this, 'UnitLinkedError');
  }
  readonly unit: UnitFileName;

  constructor(unit: UnitFileName) {
    super(
      `A symlink has the name ${unit} in the folder, and an install does not write over it`,
    );
    this.unit = unit;
  }
}

/**
 * A symlink is at the place of a drop-in or of its folder, and an install does not write over it. `path` is the place of the drop-in in both cases.
 * - At the file: `path` is the symlink. One to /dev/null hides a drop-in of that name. A drop-in of another name is not affected.
 * - At the folder `<unit>.d`: the folder of `path` is the symlink, and `path` itself does not have to be one. The folder can hold the drop-ins of other units. Each drop-in of that unit rejects, whatever its name.
 */
export class DropInLinkedError extends SystemdError {
  override readonly name = 'DropInLinkedError';
  static {
    errors.brandOperational(this, 'DropInLinkedError');
  }
  readonly dropIn: DropInId;
  readonly path: string;

  constructor(dropIn: DropInId, path: string) {
    super(
      `A symlink is at ${JSON.stringify(path)} or at its folder, and an install does not write over it`,
    );
    this.dropIn = dropIn;
    this.path = path;
  }
}

/** systemd loads another file for the unit than the one of an install: one in a folder that it reads first, such as /etc before /run, or a transient unit. Nothing started from the file of the install. */
export class UnitShadowedError extends SystemdError {
  override readonly name = 'UnitShadowedError';
  static {
    errors.brandOperational(this, 'UnitShadowedError');
  }
  readonly unit: UnitFileName;
  /** The file or the symlink that systemd finds first. */
  readonly by: AbsolutePath;

  constructor(unit: UnitFileName, by: AbsolutePath) {
    super(
      `systemd loads ${unit} from the folder ${posix.dirname(by)}, and not from the one of the install`,
    );
    this.unit = unit;
    this.by = by;
  }
}

/** systemd reads another drop-in of the same path, in a folder that it reads first, such as /etc before /run. It says nothing about the one that it leaves out, so an install writes none. */
export class DropInShadowedError extends SystemdError {
  override readonly name = 'DropInShadowedError';
  static {
    errors.brandOperational(this, 'DropInShadowedError');
  }
  readonly dropIn: DropInId;
  /** What systemd finds first. */
  readonly by: AbsolutePath;

  constructor(dropIn: DropInId, by: AbsolutePath) {
    super(
      `systemd reads ${JSON.stringify(by)}, and not a drop-in of the same path in the folder of the install`,
    );
    this.dropIn = dropIn;
    this.by = by;
  }
}

/**
 * This process runs in a unit that an install or an uninstall would stop or restart, so the call would end itself in the middle, and each time again. Or a job of the call waits for a job of that unit: its start, its stop or its reload.
 *
 * systemd does not say whether that job needs this process. If it does, neither would end, so the call rejects. If it does not, as an `ExecReload=` that ends by itself, call again when it has ended. For each other case, run the call in a transient unit of its own, with `SystemdRun`, and do not wait for it there.
 */
export class CallerUnitError extends SystemdError {
  override readonly name = 'CallerUnitError';
  static {
    errors.brandOperational(this, 'CallerUnitError');
  }
  /** The unit that this process runs in. */
  readonly unit: UnitName;
  /**
   * `before the write`: nothing changed.
   * `after the reload`: an install would stop or restart `unit`, and could see that only after the reload. The files are written, nothing stopped or started, no changed unit is enabled, and the same install from elsewhere finishes it. The causes:
   * - A new file says it: a new socket for `unit`, a `Conflicts=`, or a unit that no longer refuses a restart.
   * - A unit that the call starts or restarts, or one that such a start pulls in, conflicts with `unit`, also when its own file is not new.
   * - A restart of the call starts a unit again that passes another restart of the call on to `unit`. systemd 259 can do that. 263 does not, and the call rejects there too.
   *
   * `in the queue`: a job of the call waits for a job of `unit`. It stays in the queue, and systemd does it when `unit` has started, stopped or reloaded. No changed unit is enabled, and the same call finishes it, from elsewhere or when the job of `unit` has ended. After an `uninstall()`, the units are disabled and their files are still there. Only a unit with `RefuseManualStop=yes` stops after its file is gone, so when the call waits for that stop, the files are removed.
   */
  readonly found: 'before the write' | 'after the reload' | 'in the queue';

  constructor(unit: UnitName, found: CallerUnitError['found']) {
    super(
      found === 'in the queue'
        ? `A job of the call waits for a job of ${unit}, which this process runs in, and nothing says whether that job needs this process. Call again when the start, the stop or the reload of ${unit} has ended`
        : `This process runs in ${unit}, and the call would stop or restart that unit and so end itself. It found this ${found}`,
    );
    this.unit = unit;
    this.found = found;
  }
}

/** The job of a scope for processes that run is over, and the manager did not move each of them, such as one of another user in a user manager. Those that it moved stay in the scope, which is `failed` and keeps its name until `resetFailed()`. The journal of the manager says why. */
export class ProcessesNotMovedError extends SystemdError {
  override readonly name = 'ProcessesNotMovedError';
  static {
    errors.brandOperational(this, 'ProcessesNotMovedError');
  }
  readonly unit: UnitName<'scope'>;

  constructor(unit: UnitName<'scope'>) {
    super(`The manager did not move each of the processes into ${unit}`);
    this.unit = unit;
  }
}

/** A verb on unit files is for the manager of another machine, container or capsule, or of another user, and systemd did not boot the machine of this process. There systemctl never asks that manager: it reads or changes the unit files of this machine, and exits with 0. So it did not run, and nothing changed. */
export class ClientSideInstallError extends SystemdError {
  override readonly name = 'ClientSideInstallError';
  static {
    errors.brandOperational(this, 'ClientSideInstallError');
  }
  /** The verb of systemctl, such as `enable`. */
  readonly verb: string;
  readonly connection: Exclude<Connection, OwnConnection>;

  constructor(verb: string, connection: Exclude<Connection, OwnConnection>) {
    super(
      `systemd did not boot this machine, so systemctl ${connection.join(' ')} ${verb} would work on the unit files of this machine`,
    );
    this.verb = verb;
    this.connection = connection;
  }
}

/** The connection comes first in the arguments. */
function userHint({ args }: ProgramExit): string {
  return args[0] === '--user'
    ? '\nA user manager needs XDG_RUNTIME_DIR or DBUS_SESSION_BUS_ADDRESS, and a login or lingering.'
    : '';
}

/** The program runs, and does not reach the manager. Also in a chroot that has no way to one. */
export class ManagerUnavailableError extends ProgramError {
  override readonly name = 'ManagerUnavailableError';
  static {
    errors.brandOperational(this, 'ManagerUnavailableError');
  }

  constructor(exit: ProgramExit) {
    super(
      `${exit.program} does not reach the manager${spokenWords(exit)}${userHint(exit)}`,
      exit,
    );
  }
}

/** Root, or a rule of polkit, is needed, or the manager is the one of another user. `cause` is the error of Node.js, or the ProgramFailedError with the words of the program. */
export class PermissionDeniedError extends SystemdError {
  override readonly name = 'PermissionDeniedError';
  static {
    errors.brandOperational(this, 'PermissionDeniedError');
  }

  constructor(cause: Error) {
    super(cause.message, { cause });
  }
}

/** A program of systemd is not on the PATH of `env`: this system has no systemd, or not all of it. */
export class SystemdUnavailableError extends SystemdError {
  override readonly name = 'SystemdUnavailableError';
  static {
    errors.brandOperational(this, 'SystemdUnavailableError');
  }

  constructor(program: ProgramError['program'], cause: Error) {
    super(
      `${program} is not on the PATH, so this system has no systemd, or not all of it`,
      { cause },
    );
  }
}

/** systemd-analyze refused the text of a calendar, a span or a timestamp. The message holds neither the text nor the reason: both are fields. */
export class InvalidExpressionError extends SystemdError {
  override readonly name = 'InvalidExpressionError';
  static {
    errors.brandOperational(this, 'InvalidExpressionError');
  }
  readonly text: string;
  readonly stderr: string;

  constructor(text: string, refusal: ProgramFailedError) {
    super(
      'systemd-analyze refused the text of an expression. Its words are in stderr, and they can quote the text',
      { cause: refusal },
    );
    this.text = text;
    this.stderr = refusal.stderr;
  }
}
