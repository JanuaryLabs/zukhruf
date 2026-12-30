import {
  DEBIAN,
  type Distribution,
  type Login,
  ROOT,
  runProgram,
  startMachine,
} from './machine.ts';
import { WAIT_FOR } from './wait-for.ts';

/** What each module below starts with. */
export const PRELUDE = `
  import assert from 'node:assert/strict';
  import { access, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
  import { setTimeout as delay } from 'node:timers/promises';
  import { CallerUnitError, DropInFile, DropInLinkedError, DropInShadowedError, ProgramFailedError, Service, ServiceFile, Slice, Socket, SystemManager, SystemdAnalyze, Timer, TimerFile, UnitFiles, UnitLinkedError, UnitMaskedError, UnitRefusedError, UnitShadowedError, UserManager } from '@zukhruf/systemd';
  const isRoot = process.getuid() === 0;
  const options = { env: process.env, clock: globalThis };
  const manager = isRoot ? new SystemManager(options) : new UserManager(options);
  const links = new UnitFiles(manager);
  const folder = isRoot ? '/etc/systemd/system' : '/home/runner/.config/systemd/user';
  const runtime = isRoot ? '/run/systemd/system' : '/run/user/1001/systemd/user';
  const scratch = await mkdtemp('/tmp/install-');
  const WANTED = '[Install]\\nWantedBy=timers.target\\n';
  const file = (name, text) => ({ manager: 'any', name, text });
  const sleeper = (name, install = WANTED, seconds = 600) =>
    file(name, '[Service]\\nExecStart=/bin/sleep ' + seconds + '\\n' + install);
  /** Its program adds one line to a file for each run. */
  const counter = (name, comment = '') =>
    file(name, '[Service]\\nType=oneshot\\nExecStart=/bin/sh -c "echo ran >> ' + scratch + '/' + name + '"\\n' + comment + WANTED);
  const runs = async (name) => {
    try {
      return (await readFile(scratch + '/' + name, 'utf8')).split('\\n').length - 1;
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
  };
  const factsOf = (name) =>
    new Service(manager, name).show(['ActiveState', 'UnitFileState', 'MainPID', 'InvocationID', 'LoadState']);
  /** Whether the manager still has the old file of a unit that runs. */
  const isStale = async (name) =>
    (await new Service(manager, name).show(['NeedDaemonReload'])).NeedDaemonReload === 'yes';
  /** With lstat, also for a link to a file that is gone. */
  const isThere = async (path, read = access) => {
    try {
      await read(path);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  };
  ${WAIT_FOR}
  /**
   * The process of a sleeper, once it runs /bin/sleep. The start of a simple
   * service is over while its process is still the executor of systemd, with
   * the environment of the manager. /proc/<pid>/exe names the program before
   * the kernel gives its command line and its environment.
   */
  const sleepOf = async (name) => {
    const { MainPID } = await factsOf(name);
    const seconds = await waitFor(async () => {
      const words = (await readFile('/proc/' + MainPID + '/cmdline', 'utf8')).split('\\0');
      assert.equal(words[0], '/bin/sleep', 'The process ' + MainPID + ' of ' + name + ' has the command line "' + words.join(' ').trimEnd() + '"');
      return words[1];
    });
    return { MainPID, seconds };
  };
  const program = async (name) => (await sleepOf(name)).seconds;
  const stateOf = async (name) => {
    const { ActiveState, UnitFileState } = await factsOf(name);
    return ActiveState + ' ' + UnitFileState;
  };
  /** The names in the folder that begin with one of these, also those of links and drafts. */
  const leftOf = async (...names) =>
    (await readdir(folder, { recursive: true })).filter((path) => names.some((name) => path.split('/').at(-1).startsWith(name)));
  /** A drop-in that gives each unit that reads it a description. */
  const named = (unit, name, description) => ({ manager: 'any', unit, name, text: '[Unit]\\nDescription=' + description + '\\n' });
  const pathOf = (unit, name) => folder + '/' + unit + '.d/' + name;
  const loadedFrom = (name) => new Service(manager, name).show(['Description', 'DropInPaths']);
  /** The verbs of systemctl from now on, without the questions. */
  const watchVerbs = () => {
    const systemctl = manager.systemctl.bind(manager);
    const verbs = [];
    manager.systemctl = (args, options) => {
      if (args[0] !== 'show' && args[0] !== 'whoami') verbs.push(args[0]);
      return systemctl(args, options);
    };
    return verbs;
  };
  /** The runtime folder of the package for this manager. */
  const kept = (isRoot ? '/run' : '/run/user/1001') + '/zukhruf-systemd';
  const REFUSED = file('refused.service', '[Service]\\nType=oneshot\\n' + WANTED);
  const held = (seconds, install = WANTED) => sleeper('b-held.service', install, seconds);
  /** While it runs, systemd starts b-held.service again whenever that is down. */
  const holder = (seconds) =>
    file('z-up.service', '[Unit]\\nUpholds=b-held.service\\n' + sleeper('z-up.service', WANTED, seconds).text);
`;

/**
 * Writes `script`, the program of a unit. Its `call()` makes the one call that
 * the file `work` names, of the manager of the user that the unit runs as, and
 * gives what came of it. `body` is what the program does with that. `CALL` is
 * the script as an `ExecStart=` has it.
 */
export const callerScript = (body: string) => `
  const script = scratch + '/call.mjs';
  await writeFile(script, \`
    import { readFile } from 'node:fs/promises';
    const systemd = await import('/opt/program/node_modules/@zukhruf/systemd/dist/index.js');
    const options = { env: process.env, clock: globalThis };
    const isRoot = process.getuid() === 0;
    const manager = isRoot ? new systemd.SystemManager(options) : new systemd.UserManager(options);
    const scratch = process.argv[2];
    const task = JSON.parse(await readFile(scratch + '/work', 'utf8'));
    const call = () => manager[task.work](...task.args).then(() => 'resolved', (error) => error.name + ' ' + error.unit + ' ' + error.found);
    ${body}
  \`);
  const CALL = process.execPath + ' ' + script + ' ' + scratch;
`;

/** A program that writes its answer when the call is over, and ends or, with one more argument, stays. */
export const CALLER = `
  ${callerScript(`
    import { writeFile } from 'node:fs/promises';
    if (process.argv[3] !== undefined) setInterval(() => {}, 1e6);
    await writeFile(scratch + '/answer', await call());
  `)}
  const answerOf = (call) => waitFor(async () => {
    const answer = (await isThere(scratch + '/answer')) ? await readFile(scratch + '/answer', 'utf8') : '';
    assert.notEqual(answer, '', 'No answer of ' + call);
    return answer;
  });
  /** What the program says about its call, when this verb on this unit starts it. */
  const said = async (verb, unit, work, ...args) => {
    await rm(scratch + '/answer', { force: true });
    await writeFile(scratch + '/work', JSON.stringify({ work, args }));
    await assert.doesNotReject(manager.systemctl([verb, '--', unit], { signal: AbortSignal.timeout(60_000) }), 'The ' + verb + ' of ' + unit + ' does not end while its program calls ' + work + '()');
    return answerOf(work + '() after the ' + verb + ' of ' + unit);
  };
  const put = async (name, text) => {
    await mkdir(folder, { recursive: true });
    await writeFile(folder + '/' + name, text);
    await manager.reload();
  };
  const until = (name, state) => waitFor(async () => assert.deepEqual([name, await stateOf(name)], [name, state]));
  const withUnit = (name, unit, install = WANTED, seconds = 600) =>
    file(name, '[Unit]\\n' + unit + '\\n' + sleeper(name, install, seconds).text);
`;

/** A behavior of the local managers, which a program in a machine proves. Both managers share the code of LocalManager, so a row runs as root. `runs` names the machines of a row that needs another manager or another systemd. */
interface BehaviorRow {
  behavior: string;
  /** Default: root on DEBIAN. */
  runs?: readonly BehaviorMachine[];
  /** Runs after `PRELUDE`. */
  module: string;
}

interface BehaviorMachine {
  distribution: Distribution;
  login: Login;
}

/** One row on one machine: a test. */
class BehaviorCase {
  readonly title: string;
  readonly #machine: BehaviorMachine;
  readonly #module: string;

  constructor({ behavior, module }: BehaviorRow, machine: BehaviorMachine) {
    const { distribution, login } = machine;
    this.title = `${behavior}, as ${login.User} on systemd ${distribution.release}`;
    this.#machine = machine;
    this.#module = module;
  }

  /** Runs the module in a machine of its own, and rejects when an assertion of it fails. */
  async prove(signal: AbortSignal): Promise<void> {
    const { distribution, login } = this.#machine;
    // Arrange
    await using machine = await startMachine(distribution, signal);

    // Act and assert
    await runProgram(machine, login, PRELUDE + this.#module);
  }
}

/** The behaviors that one test file proves. */
export class Behaviors {
  readonly #rows: readonly BehaviorRow[];

  constructor(rows: readonly BehaviorRow[]) {
    this.#rows = rows;
  }

  /** One case for each machine of each row. */
  cases(): BehaviorCase[] {
    return this.#rows.flatMap((row) =>
      (row.runs ?? [{ distribution: DEBIAN, login: ROOT }]).map(
        (machine) => new BehaviorCase(row, machine),
      ),
    );
  }
}
