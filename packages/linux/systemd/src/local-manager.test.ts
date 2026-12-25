import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  DISTRIBUTIONS,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';
import { UserManager } from './user-manager.ts';

/** What each module below starts with. */
const PRELUDE = `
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

/** Runs a call in a process of its own, which gets a SIGKILL after its nth change. Says how it ended: `changesOf()` gives the number of its changes, or undefined when the kill came first. */
const KILLED = `
  import { spawnSync } from 'node:child_process';
  const changesOf = (work, after, ...args) => {
    const module = \`
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      let changes = 0;
      const changed = () => {
        if (++changes === \${after}) process.kill(process.pid, 'SIGKILL');
      };
      for (const verb of ['writeFile', 'rename', 'rm']) {
        const run = fs[verb];
        fs[verb] = async (path, ...rest) => {
          const result = await run(path, ...rest);
          if (!path.includes('.lock')) changed();
          return result;
        };
      }
      syncBuiltinESMExports();
      const { SystemManager, UserManager } = await import('@zukhruf/systemd');
      const options = { env: process.env, clock: globalThis };
      const manager = process.getuid() === 0 ? new SystemManager(options) : new UserManager(options);
      const systemctl = manager.systemctl.bind(manager);
      manager.systemctl = async (args, options) => {
        const stdout = await systemctl(args, options);
        if (args[0] !== 'show' && args[0] !== 'whoami') changed();
        return stdout;
      };
      await manager.\${work}(...\${JSON.stringify(args)});
      process.stdout.write(String(changes));
    \`;
    const { signal, status, stderr, stdout } = spawnSync(process.execPath, ['--input-type=module', '--eval', module], { encoding: 'utf8' });
    if (signal !== null) return undefined;
    assert.equal(status, 0, stderr);
    return Number(stdout);
  };
  const killed = (...call) => changesOf(...call) === undefined;
`;

/** One kill costs about 200 runs of systemctl, so all the kills of a behavior in one test came near the time limit of a test on a busy host. */
const PARTS = 4;

/**
 * One test for each part of the kills of a behavior, in a machine of its own:
 * every kill arranges its own units. A part makes each `PARTS`th kill, until
 * the call ends before the kill, so a new change in a call is in a part too.
 */
const inParts = ({ behavior, module }: { behavior: string; module: string }) =>
  Array.from({ length: PARTS }, (_, index) => index + 1).map((part) => ({
    behavior: `${behavior}, kills ${part}, ${part + PARTS}, ${part + 2 * PARTS} and on`,
    module: `
      ${KILLED}
      const killsOf = (part, changes) =>
        Array.from({ length: changes }, (_, index) => index + 1).filter((after) => after % ${PARTS} === part % ${PARTS});
      /** Makes the kills of this part. \`oneKill\` gives what \`changesOf()\` gave. Says how many changes the whole call makes. */
      const eachKill = async (oneKill) => {
        const made = [];
        for (let after = ${part}; ; after += ${PARTS}) {
          const changes = await oneKill(after);
          if (changes === undefined) {
            made.push(after);
            continue;
          }
          // Not every run of a call makes the same number: with Upholds=, some need a second stop.
          const most = Math.max(changes, ...made);
          assert.deepEqual(made, killsOf(${part}, most));
          const all = Array.from({ length: ${PARTS} }, (_, index) => killsOf(index + 1, most)).flat();
          assert.deepEqual(all.toSorted((a, b) => a - b), Array.from({ length: most }, (_, index) => index + 1));
          return changes;
        }
      };
      ${module}
    `,
  }));

/**
 * Writes `script`, the program of a unit. Its `call()` makes the one call that
 * the file `work` names, of the manager of the user that the unit runs as, and
 * gives what came of it. `body` is what the program does with that. `CALL` is
 * the script as an `ExecStart=` has it.
 */
const callerScript = (body: string) => `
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
const CALLER = `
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

/** A changed door.socket stops door.service, and with it each unit here that requires it. */
const TRANSIENT = `
  ${CALLER}
  import { execFileSync } from 'node:child_process';
  const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
  const DOOR = 'Requires=door.service\\nAfter=door.service\\n';
  const putOutside = async (name, unit = '') => {
    await put(name, withUnit(name, DOOR + unit, '').text);
    await new Service(manager, name).start();
  };
  /** Starts gone.service with systemd-run. systemd forgets it when it stops. */
  const runTransient = (...program) =>
    execFileSync('systemd-run', [isRoot ? '--system' : '--user', '--unit=gone.service', '-p', 'Requires=door.service', '-p', 'After=door.service', ...program], { stdio: 'pipe' });
  /** One that systemd keeps after its stop, as failed, until a reset-failed. */
  const runFailing = async () => {
    runTransient('/bin/sh', '-c', 'trap "exit 3" TERM; touch ' + scratch + '/trapped; while :; do sleep 0.1; done');
    await waitFor(async () => assert.ok(await isThere(scratch + '/trapped')));
  };
  /** A oneshot service of the call that failed since its install, so the next one starts it. */
  const failedOnce = async (...others) => {
    const once = file('once.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sh -c "echo ran >> ' + scratch + '/once.service; test ! -e ' + scratch + '/broken"\\n' + WANTED);
    await manager.install([once, ...others]);
    await writeFile(scratch + '/broken', '');
    await assert.rejects(new Service(manager, 'once.service').start(), ProgramFailedError);
    assert.equal(await stateOf('once.service'), 'failed enabled');
    return once;
  };
  /** Does this between the last question of an install and its first start. */
  const beforeStart = (work) => {
    const systemctl = manager.systemctl.bind(manager);
    let isFirst = true;
    manager.systemctl = async (args, options) => {
      if (args[0] === 'start' && isFirst) {
        isFirst = false;
        await work(systemctl);
      }
      return systemctl(args, options);
    };
  };
`;

/** Each module runs once as root, for the system manager, and once as a user, for the manager of that user. */
const BEHAVIORS: { behavior: string; module: string }[] = [
  {
    behavior:
      'install() writes a service and its timer, starts and enables the timer only, and a second install changes nothing',
    module: `
      const service = new ServiceFile({
        manager: 'any',
        name: 'report.service',
        Service: { Type: 'oneshot', ExecStart: [['/bin/touch', scratch + '/ran']] },
      });
      const timer = new TimerFile({
        manager: 'any',
        name: 'report.timer',
        Timer: { OnCalendar: [await new SystemdAnalyze(options).calendar('*-01-01')] },
        Install: { WantedBy: ['timers.target'] },
      });
      process.umask(0o077);

      await manager.install([service, timer]);

      assert.equal(await manager.folder(), folder);
      for (const { name, text } of [service, timer]) {
        assert.equal(await readFile(folder + '/' + name, 'utf8'), text);
        assert.equal((await stat(folder + '/' + name)).mode & 0o777, 0o644);
      }
      assert.deepEqual((await readdir(folder)).filter((name) => name.includes('.tmp')), []);
      const installed = await new Timer(manager, 'report.timer').show(['ActiveState', 'UnitFileState', 'InvocationID']);
      assert.equal(installed.ActiveState, 'active');
      assert.equal(installed.UnitFileState, 'enabled');
      assert.equal((await factsOf('report.service')).UnitFileState, 'static');
      assert.equal(await isThere(scratch + '/ran'), false);
      const { mtimeMs } = await stat(folder + '/report.timer');

      await manager.install([service, timer]);

      assert.deepEqual(await new Timer(manager, 'report.timer').show(['ActiveState', 'UnitFileState', 'InvocationID']), installed);
      assert.equal((await stat(folder + '/report.timer')).mtimeMs, mtimeMs);
    `,
  },
  {
    behavior:
      'install() runs an enabled oneshot service once, and again when its file changes',
    module: `
      await manager.install([counter('once.service')]);
      await manager.install([counter('once.service')]);
      assert.equal(await runs('once.service'), 1);
      assert.equal(await links.state('once.service'), 'enabled');

      await manager.install([counter('once.service', '# new\\n')]);
      assert.equal(await runs('once.service'), 2);
      assert.equal(await links.state('once.service'), 'enabled');
    `,
  },
  {
    behavior:
      'install() of a changed file stops the old unit, moves its links, and leaves a unit with no [Install] section running',
    module: `
      await manager.install([sleeper('moved.service'), sleeper('dropped.service'), sleeper('static.service', '')]);
      await new Service(manager, 'static.service').start();
      const before = await factsOf('moved.service');
      const running = await factsOf('static.service');

      await manager.install([
        sleeper('moved.service', '[Install]\\nWantedBy=paths.target\\n', 700),
        sleeper('dropped.service', '', 700),
        sleeper('static.service', '', 700),
      ]);

      const after = await factsOf('moved.service');
      assert.equal(after.ActiveState, 'active');
      assert.notEqual(after.MainPID, before.MainPID);
      assert.equal(await program('moved.service'), '700');
      assert.equal(await isThere(folder + '/timers.target.wants/moved.service'), false);
      assert.equal(await isThere(folder + '/paths.target.wants/moved.service'), true);
      const dropped = await factsOf('dropped.service');
      assert.equal(dropped.ActiveState, 'inactive');
      assert.equal(dropped.UnitFileState, 'static');
      assert.equal(await isThere(folder + '/timers.target.wants/dropped.service'), false);
      assert.equal((await factsOf('static.service')).MainPID, running.MainPID);
      assert.equal(await isStale('static.service'), false);
    `,
  },
  {
    behavior: 'install() goes on after an install that stopped halfway',
    module: `
      await mkdir(folder, { recursive: true });
      const put = ({ name, text }) => writeFile(folder + '/' + name, text, { mode: 0o644 });

      // Stopped after the write, before the reload.
      await manager.install([sleeper('stale.service')]);
      const old = await factsOf('stale.service');
      await links.disable(['stale.service']);
      await new Service(manager, 'stale.service').stop();
      await put(sleeper('stale.service', WANTED, 700));
      await manager.install([sleeper('stale.service', WANTED, 700)]);
      assert.match((await new Service(manager, 'stale.service').show(['ExecStart'])).ExecStart, /sleep 700/);
      assert.notEqual((await factsOf('stale.service')).InvocationID, old.InvocationID);

      // The same, with a unit that runs, so the manager keeps the old file.
      await manager.install([sleeper('awake.service', '')]);
      await new Service(manager, 'awake.service').start();
      await put(sleeper('awake.service', '', 700));
      assert.equal(await isStale('awake.service'), true);
      await manager.install([sleeper('awake.service', '', 700)]);
      assert.equal(await isStale('awake.service'), false);

      // The same, with a template, which no manager can be asked about.
      const awake = new Service(manager, 'awake@one.service');
      await manager.install([sleeper('awake@.service', '')]);
      await awake.start();
      const { MainPID } = await factsOf(awake.name);
      await put(sleeper('awake@.service', '', 700));
      assert.equal(await isStale(awake.name), true);
      await manager.install([sleeper('awake@.service', '', 700)]);
      assert.equal(await isStale(awake.name), false);
      assert.equal((await factsOf(awake.name)).MainPID, MainPID);
      await awake.restart();
      assert.match((await awake.show(['ExecStart'])).ExecStart, /sleep 700/);

      // Stopped after the reload, before the start.
      await put(counter('forgotten.service'));
      await manager.reload();
      await manager.install([counter('forgotten.service')]);
      assert.equal(await runs('forgotten.service'), 1);

      // Stopped between the start and the enable, and then the file changed.
      await put(sleeper('half.service'));
      await manager.reload();
      await new Service(manager, 'half.service').start();
      const half = await factsOf('half.service');
      await manager.install([sleeper('half.service', WANTED, 700)]);
      const whole = await factsOf('half.service');
      assert.notEqual(whole.MainPID, half.MainPID);
      assert.equal(whole.UnitFileState, 'enabled');
    `,
  },
  {
    behavior:
      'install() rejects for a mask in the folder and writes nothing, and names a mask of another folder',
    module: `
      await mkdir(folder, { recursive: true });
      await mkdir(runtime, { recursive: true });
      await symlink('/dev/null', folder + '/shut.service');

      await assert.rejects(
        manager.install([sleeper('open.service'), sleeper('shut.service')]),
        (error) => error instanceof UnitMaskedError && error.unit === 'shut.service',
      );
      assert.equal(await isThere(folder + '/open.service'), false);
      assert.equal(await readlink(folder + '/shut.service'), '/dev/null');

      // The mask of the folder that comes first hides the new file.
      await assert.rejects(
        manager.install([sleeper('shut.service')], { runtime: true }),
        (error) => error instanceof UnitMaskedError && error.unit === 'shut.service',
      );
      assert.equal(await isThere(runtime + '/shut.service'), false);

      // An enabled file of a folder that comes first hides this mask.
      await manager.install([sleeper('above.service')]);
      await symlink('/dev/null', runtime + '/above.service');
      await assert.rejects(
        manager.install([sleeper('above.service')], { runtime: true }),
        (error) => error instanceof UnitMaskedError && error.unit === 'above.service',
      );
      assert.equal(await readlink(runtime + '/above.service'), '/dev/null');
    `,
  },
  {
    behavior:
      'install() rejects for a file that the manager refuses, with and without an [Install] section, before it starts or enables a unit',
    module: `
      const refused = (install) => file('bad.service', '[Service]\\nType=oneshot\\n' + install);
      for (const install of [WANTED, '']) {
        await assert.rejects(
          manager.install([sleeper('good.service'), refused(install)]),
          (error) => error instanceof UnitRefusedError && error.unit === 'bad.service' && error.loadError !== '',
        );
        const good = await factsOf('good.service');
        assert.equal(good.ActiveState, 'inactive');
        assert.equal(good.UnitFileState, 'disabled');
        assert.notEqual(await links.state('bad.service'), 'enabled');
      }

      await manager.install([sleeper('good.service'), sleeper('bad.service')]);
      assert.equal((await factsOf('bad.service')).ActiveState, 'active');

      // The unit runs, and its new file is refused.
      for (let call = 0; call < 2; call++) {
        await assert.rejects(manager.install([refused(WANTED)]), UnitRefusedError);
        const kept = await factsOf('bad.service');
        assert.equal(kept.ActiveState, 'active');
        assert.equal(kept.UnitFileState, 'disabled');
        assert.equal(await program('bad.service'), '600');
      }
      await manager.uninstall(['good.service', 'bad.service']);
      assert.deepEqual(await manager.installed(), []);
      assert.equal((await factsOf('bad.service')).LoadState, 'not-found');
    `,
  },
  {
    behavior:
      'install() of a unit whose program is not there yet resolves, and the unit runs when somebody wrote the program',
    module: `
      const later = scratch + '/later';
      await manager.install([file('later.service', '[Service]\\nType=oneshot\\nExecStart=' + later + '\\n')]);
      await assert.rejects(new Service(manager, 'later.service').start(), ProgramFailedError);

      await writeFile(later, '#!/bin/sh\\ntouch ' + scratch + '/ran\\n', { mode: 0o755 });
      await new Service(manager, 'later.service').start();

      assert.equal(await isThere(scratch + '/ran'), true);
    `,
  },
  {
    behavior:
      'install() enables no unit of a call when one start fails, and the next install and uninstall() go on',
    module: `
      const third = (gate) => file('two.service', '[Service]\\nType=oneshot\\nExecStart=/bin/test -e ' + gate + '\\n' + WANTED);
      const files = [sleeper('one.service'), third(scratch + '/gate'), sleeper('three.service')];

      await assert.rejects(
        manager.install(files),
        (error) => error instanceof ProgramFailedError && error.stderr.includes('two.service'),
      );

      const states = async () => {
        const facts = await Promise.all(files.map(({ name }) => factsOf(name)));
        return facts.map(({ ActiveState, UnitFileState }) => ActiveState + ' ' + UnitFileState);
      };
      assert.deepEqual(await states(), ['active disabled', 'failed disabled', 'active disabled']);
      assert.deepEqual(await manager.installed(), ['one.service', 'three.service', 'two.service']);

      await writeFile(scratch + '/gate', '');
      await manager.install(files);
      assert.deepEqual(await states(), ['active enabled', 'inactive enabled', 'active enabled']);

      await rm(scratch + '/gate');
      await assert.rejects(manager.install([{ ...files[1], text: '# new\\n' + files[1].text }]), ProgramFailedError);
      await manager.uninstall(files.map(({ name }) => name));
      assert.deepEqual(await manager.installed(), []);
      assert.deepEqual(await manager.units({ patterns: files.map(({ name }) => name) }), []);
    `,
  },
  {
    behavior:
      'install() starts a unit that is at its start limit, and one that is still broken fails for its own reason',
    module: `
      const limit = '[Unit]\\nStartLimitBurst=2\\nStartLimitIntervalSec=600\\n';
      const broken = file('limited.service', limit + '[Service]\\nType=oneshot\\nExecStart=/bin/false\\n' + WANTED);
      const fixed = counter('limited.service');
      fixed.text = limit + fixed.text;
      const limited = new Service(manager, 'limited.service');
      const lastRun = async () => (await factsOf('limited.service')).InvocationID;
      /** Each run has an id of its own, and a start at the limit runs nothing. */
      const reachLimit = async () => {
        for (let start = 0; start < 2; start++) await assert.rejects(limited.start(), ProgramFailedError);
        const last = await lastRun();
        await assert.rejects(limited.start(), ProgramFailedError);
        assert.equal(await lastRun(), last);
        return last;
      };
      await assert.rejects(manager.install([broken]), ProgramFailedError);

      const last = await reachLimit();
      await assert.rejects(manager.install([broken]), ProgramFailedError);
      assert.notEqual(await lastRun(), last);
      assert.equal((await limited.show(['Result'])).Result, 'exit-code');

      await reachLimit();
      await manager.install([fixed]);
      assert.equal(await runs('limited.service'), 1);
      assert.equal(await links.state('limited.service'), 'enabled');

      // A timer keeps the service in memory, and each start succeeds.
      const keeper = file('often.timer', '[Timer]\\nOnBootSec=1y\\n' + WANTED);
      for (let install = 0; install < 4; install++) {
        const often = sleeper('often.service', WANTED, 600 + install);
        often.text = limit + often.text;
        await manager.install([often, keeper]);
      }
      assert.equal(await stateOf('often.service'), 'active enabled');
    `,
  },
  {
    behavior:
      'install() of a changed socket lets the next client start its service, also when that service is at its start limit',
    module: `
      import { connect } from 'node:net';
      const limited = sleeper('q.service', '');
      limited.text = '[Unit]\\nStartLimitBurst=2\\nStartLimitIntervalSec=600\\n' + limited.text;
      const socket = (port) => file('q.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const service = new Service(manager, 'q.service');
      await manager.install([socket(7400), limited]);
      for (let start = 0; start < 2; start++) {
        await service.start();
        await service.stop();
      }
      await assert.rejects(service.start(), ProgramFailedError);

      await manager.install([socket(7401), limited]);

      const client = connect(7401, '127.0.0.1');
      client.on('error', () => {});
      try {
        // Until the client starts the service, or the socket ends.
        await waitFor(async () => assert.notDeepEqual([await stateOf('q.service'), await stateOf('q.socket')], ['inactive static', 'active enabled']));
        assert.equal(await stateOf('q.service'), 'active static');
        assert.equal(await stateOf('q.socket'), 'active enabled');
      } finally {
        client.destroy();
      }
    `,
  },
  {
    behavior: 'install() of a timer that failed keeps the time of its last run',
    module: `
      const timer = new Timer(manager, 'brisk.timer');
      const files = [
        counter('brisk.service'),
        file('brisk.timer', '[Unit]\\nStartLimitBurst=1\\nStartLimitIntervalSec=600\\n[Timer]\\nOnActiveSec=1ms\\nAccuracySec=1ms\\n' + WANTED),
      ];
      files[0].text = files[0].text.replace(WANTED, '');
      await manager.install(files);
      await waitFor(async () => assert.notEqual(await runs('brisk.service'), 0));
      // Not enabled, so only its failure keeps the timer loaded.
      await links.disable(['brisk.timer']);
      await assert.rejects(timer.restart(), ProgramFailedError);
      const facts = () => timer.show(['ActiveState', 'LastTriggerUSec']);
      const failed = await facts();
      assert.equal(failed.ActiveState, 'failed');
      assert.notEqual(failed.LastTriggerUSec, '');

      await assert.rejects(manager.install(files), ProgramFailedError);

      assert.deepEqual(await facts(), failed);
    `,
  },
  {
    behavior:
      'uninstall() removes the links that somebody made in the other place, and no link of another unit',
    module: `
      const names = ['gone.service', 'stay.service'];
      const link = (place, name) => isThere(place + '/timers.target.wants/' + name, lstat);
      await manager.install(names.map((name) => sleeper(name)));
      await links.enable(names, { runtime: true });
      await manager.uninstall(['gone.service']);
      assert.deepEqual([await link(folder, 'gone.service'), await link(runtime, 'gone.service')], [false, false]);
      assert.equal(await links.state('gone.service'), undefined);
      assert.deepEqual([await link(folder, 'stay.service'), await link(runtime, 'stay.service')], [true, true]);

      await manager.install([sleeper('brief.service')], { runtime: true });
      await links.enable(['brief.service']);
      assert.equal(await link(folder, 'brief.service'), true);
      await manager.uninstall(['brief.service'], { runtime: true });
      assert.deepEqual([await link(folder, 'brief.service'), await link(runtime, 'brief.service')], [false, false]);
    `,
  },
  {
    behavior:
      'uninstall() from one folder leaves the file of the other with its links, and the next install of that file starts it again',
    module: `
      const link = (place, name) => isThere(place + '/timers.target.wants/' + name, lstat);
      const places = [
        { stays: {}, goes: { runtime: true }, rest: folder, emptied: runtime, state: 'enabled' },
        { stays: { runtime: true }, goes: {}, rest: runtime, emptied: folder, state: 'enabled-runtime' },
      ];
      for (const [index, { stays, goes, rest, emptied, state }] of places.entries()) {
        const name = 'twofold' + index + '.service';
        const alone = 'alone' + index + '.service';
        // First the one in /run: systemd reads it last, so an install beside a file that stays rejects.
        for (const options of [{ runtime: true }, {}]) await manager.install([sleeper(name)], options);
        await manager.install([sleeper(alone)], goes);
        await links.enable([alone], stays);
        assert.deepEqual([await link(rest, name), await link(emptied, name)], [true, true]);

        await manager.uninstall([name, alone], goes);

        assert.deepEqual(await manager.installed(goes), []);
        assert.deepEqual(await manager.installed(stays), [name]);
        assert.deepEqual([await link(rest, name), await link(emptied, name)], [true, false]);
        assert.deepEqual([await link(rest, alone), await link(emptied, alone)], [false, false]);
        const after = await factsOf(name);
        assert.equal(after.ActiveState + ' ' + after.UnitFileState, 'inactive ' + state);
        await manager.install([sleeper(name)], stays);
        const again = await factsOf(name);
        assert.equal(again.ActiveState + ' ' + again.UnitFileState, 'active ' + state);
        await manager.uninstall([name], stays);
      }
    `,
  },
  {
    behavior:
      'uninstall() leaves a linked file and a mask of the same name in the other folder',
    module: `
      const link = (place, name) => isThere(place + '/timers.target.wants/' + name, lstat);
      const linked = scratch + '/linked.service';
      await writeFile(linked, sleeper('linked.service').text);
      await links.link([linked]);
      await links.enable(['linked.service']);
      await mkdir(runtime, { recursive: true });
      await writeFile(runtime + '/linked.service', sleeper('linked.service').text);

      await manager.uninstall(['linked.service'], { runtime: true });

      assert.equal(await readlink(folder + '/linked.service'), linked);
      assert.equal(await link(folder, 'linked.service'), true);
      assert.equal(await links.state('linked.service'), 'enabled');

      await manager.install([sleeper('hidden.service')]);
      await symlink('/dev/null', runtime + '/hidden.service');
      await manager.uninstall(['hidden.service']);
      assert.equal(await link(folder, 'hidden.service'), false);
      assert.equal(await readlink(runtime + '/hidden.service'), '/dev/null');
    `,
  },
  {
    behavior:
      'install() of a template moves the links of its enabled instances, and uninstall() ends each instance',
    module: `
      const name = 'w\\\\x2da@.service';
      const instance = (text) => new Service(manager, name.replace('@', '@' + text));
      await manager.install([sleeper(name)]);
      await links.enable([instance('on').name]);
      await instance('on').start();
      await instance('off').start();
      const { MainPID } = await factsOf(instance('on').name);

      await manager.install([sleeper(name, '[Install]\\nRequiredBy=paths.target\\n', 700)]);
      assert.equal(await isThere(folder + '/timers.target.wants/' + instance('on').name), false);
      assert.equal(await isThere(folder + '/paths.target.requires/' + instance('on').name), true);
      assert.equal(await isThere(folder + '/paths.target.requires/' + instance('off').name), false);
      assert.equal((await factsOf(instance('on').name)).MainPID, MainPID);

      await manager.install([file(name, '[Service]\\nExecStart=/bin/false\\n[Install]\\nRequiredBy=paths.target\\n')]);
      await instance('off').restart();
      await waitForState(instance('off'), { activeState: 'failed' });
      await manager.uninstall([name]);
      assert.equal(await isThere(folder + '/paths.target.requires/' + instance('on').name), false);
      assert.deepEqual(await manager.units({ patterns: ['w*@*.service'] }), []);
      assert.deepEqual(await manager.installed(), []);
    `,
  },
  {
    behavior:
      'uninstall() stops the timer and its service and forgets both, and a second one resolves',
    module: `
      const timer = (name, lines) => file(name, '[Timer]\\nOnCalendar=*-01-01\\n' + lines + WANTED);
      await manager.install([
        timer('kept.timer', 'Persistent=true\\n'),
        sleeper('kept.service', ''),
        timer('plain.timer', 'Unit=kept.service\\n'),
        file('broken.service', '[Service]\\nType=oneshot\\nExecStart=/bin/false\\n'),
      ]);
      await new Service(manager, 'kept.service').start();
      await assert.rejects(new Service(manager, 'broken.service').start(), ProgramFailedError);
      const stamp = (isRoot ? '/var/lib/systemd' : '/home/runner/.local/share/systemd') + '/timers/stamp-kept.timer';
      assert.equal(await isThere(stamp), true);
      const names = ['kept.service', 'kept.timer', 'plain.timer', 'broken.service'];

      await manager.uninstall(names);

      assert.equal(await isThere(stamp), false);
      assert.deepEqual(await manager.installed(), []);
      assert.equal(await isThere(folder + '/timers.target.wants/kept.timer'), false);
      assert.deepEqual(await manager.units({ patterns: names }), []);
      await manager.uninstall(names);

      // systemd cleans no timer that failed.
      const failed = timer('failed.timer', 'Persistent=true\\nUnit=kept.service\\n');
      failed.text = '[Unit]\\nStartLimitBurst=1\\nStartLimitIntervalSec=600\\n' + failed.text;
      await manager.install([sleeper('kept.service', ''), failed]);
      await assert.rejects(new Timer(manager, 'failed.timer').restart(), ProgramFailedError);
      assert.equal(await isThere(stamp.replace('kept', 'failed')), true);
      await manager.uninstall(['kept.service', 'failed.timer']);
      assert.equal(await isThere(stamp.replace('kept', 'failed')), false);
      assert.deepEqual(await manager.units({ patterns: ['failed.timer'] }), []);
    `,
  },
  {
    behavior:
      'installed() lists the regular unit files only, and uninstall() leaves each other file alone',
    module: `
      await rm(folder, { recursive: true, force: true });
      assert.deepEqual(await manager.installed(), []);
      await mkdir(folder + '/d.service', { recursive: true });
      await writeFile(folder + '/notes.txt', '');
      await writeFile(folder + '/s.scope', '');
      await symlink('/dev/null', folder + '/m.service');
      await manager.install([sleeper('b.service', ''), file('a.timer', '[Timer]\\nOnBootSec=1y\\nUnit=b.service\\n')]);
      assert.deepEqual(await manager.installed(), ['a.timer', 'b.service']);

      await manager.uninstall(['b.service', 'm.service', 'nope.service', '../../../../etc/hostname.service']);

      assert.deepEqual(await manager.installed(), ['a.timer']);
      assert.equal(await readlink(folder + '/m.service'), '/dev/null');
    `,
  },
  {
    behavior: 'runtime keeps the file and its links in /run',
    module: `
      assert.equal(await manager.folder({ runtime: true }), runtime);
      await manager.install([counter('brief.service')], { runtime: true });
      await manager.install([counter('brief.service')], { runtime: true });
      assert.equal(await runs('brief.service'), 1);
      assert.equal(await links.state('brief.service'), 'enabled-runtime');
      assert.equal(await isThere(folder + '/brief.service'), false);
      assert.deepEqual(await manager.installed({ runtime: true }), ['brief.service']);

      await manager.uninstall(['brief.service'], { runtime: true });
      assert.deepEqual(await manager.installed({ runtime: true }), []);
      assert.equal(await isThere(runtime + '/timers.target.wants/brief.service'), false);
    `,
  },
  {
    behavior:
      'with runtime, install() moves the links in /run of a changed unit and of an enabled instance, and uninstall() leaves the link of an instance with a file of its own and removes one with no file',
    module: `
      const brief = { runtime: true };
      const linked = async (target, name) => [await isThere(folder + target + name, lstat), await isThere(runtime + target + name, lstat)];
      const set = (target) => ['one.service', 't@.service', 't@own.service'].map((name) => sleeper(name, '[Install]\\nWantedBy=' + target + '\\n'));
      await manager.install(set('timers.target'), brief);
      await links.enable(['t@on.service'], brief);

      await manager.install(set('paths.target'), brief);

      for (const name of ['one.service', 't@on.service', 't@own.service']) {
        assert.deepEqual(await linked('/timers.target.wants/', name), [false, false], name);
        assert.deepEqual(await linked('/paths.target.wants/', name), [false, true], name);
      }

      await symlink(runtime + '/lost.service', runtime + '/paths.target.wants/lost.service');
      await manager.uninstall(['t@.service', 'lost.service'], brief);

      assert.deepEqual(await linked('/paths.target.wants/', 't@own.service'), [false, true]);
      for (const name of ['t@on.service', 'lost.service'])
        assert.deepEqual(await linked('/paths.target.wants/', name), [false, false], name);
    `,
  },
  {
    behavior:
      'install() enables only a unit that nothing can start, and takes one with only Also= as enabled',
    module: `
      const also = counter('also.service');
      also.text = also.text.replace(WANTED, '[Install]\\nAlso=other.service\\n');
      const byHand = sleeper('byhand.service');
      byHand.text = '[Unit]\\nRefuseManualStart=yes\\n' + byHand.text;

      await manager.install([also, sleeper('other.service'), byHand]);
      await manager.install([also, sleeper('other.service'), byHand]);

      assert.equal(await runs('also.service'), 1);
      const { ActiveState, UnitFileState } = await factsOf('byhand.service');
      assert.equal(ActiveState + ' ' + UnitFileState, 'inactive enabled');
    `,
  },
  {
    behavior:
      'install() restarts changed units that hold or require each other from their new files, and a unit that requires one comes back',
    module: `
      const app = file('h-app.service', '[Unit]\\nRequires=h-db.service\\nAfter=h-db.service\\n' + sleeper('h-app.service', '').text);
      const set = (seconds) => [held(seconds), holder(seconds), sleeper('h-db.service', WANTED, seconds), app];
      await manager.install(set(600));
      await new Service(manager, 'h-app.service').start();

      await manager.install(set(700));

      for (const { name } of set(700).slice(0, 3)) {
        assert.equal(await program(name), '700', name);
        assert.equal(await stateOf(name), 'active enabled');
        assert.equal(await isStale(name), false);
      }
      assert.equal(await stateOf('h-app.service'), 'active static');
    `,
  },
  {
    behavior:
      'install() of a changed slice keeps the services in it, and of a changed socket stops its running service first',
    module: `
      const slice = (weight) => file('v.slice', '[Slice]\\nCPUWeight=' + weight + '\\n' + WANTED);
      const inSlice = file('inside.service', '[Service]\\nSlice=v.slice\\nExecStart=/bin/sleep 600\\n');
      const socket = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const set = (weight, port) => [slice(weight), inSlice, socket(port), sleeper('door.service', '')];
      await manager.install(set(50, 7001));
      await new Service(manager, 'inside.service').start();
      await new Service(manager, 'door.service').start();
      const { MainPID } = await factsOf('inside.service');

      await manager.install(set(60, 7002));

      assert.equal((await new Slice(manager, 'v.slice').show(['CPUWeight'])).CPUWeight, '60');
      assert.equal((await factsOf('inside.service')).MainPID, MainPID);
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.match((await new Socket(manager, 'door.socket').show(['Listen'])).Listen, /7002/);
      assert.equal(await stateOf('door.service'), 'inactive static');
    `,
  },
  {
    behavior:
      'install() of a changed target starts its new Wants= and restarts no unit that is a part of it',
    module: `
      const group = (wants) => file('group.target', '[Unit]\\nWants=' + wants + '\\n' + WANTED);
      const part = file('part.service', '[Unit]\\nPartOf=group.target\\n' + sleeper('part.service', '').text);
      const added = sleeper('added.service', '');
      await manager.install([group('part.service'), part, added]);
      const before = await factsOf('part.service');
      assert.equal(before.ActiveState, 'active');

      await manager.install([group('part.service added.service'), part, added]);

      assert.equal(await stateOf('group.target'), 'active enabled');
      assert.equal(await stateOf('added.service'), 'active static');
      assert.deepEqual(await factsOf('part.service'), before);
    `,
  },
  {
    behavior:
      'a second install of the same files runs nothing but enable, starts no unit again, and starts one that is down',
    module: `
      const files = [held(600), holder(600), counter('once.service'), sleeper('plain.service', '')];
      await manager.install(files);
      const facts = () => Promise.all(files.map(({ name }) => factsOf(name)));
      const before = await facts();
      const verbs = watchVerbs();

      await manager.install(files);

      assert.deepEqual(verbs, ['enable']);
      assert.deepEqual(await facts(), before);
      await new Service(manager, 'z-up.service').stop();
      await manager.install(files);
      assert.equal(await stateOf('z-up.service'), 'active enabled');
      assert.equal(await runs('once.service'), 1);
    `,
  },
  {
    behavior:
      'install() does not run a oneshot service again when a changed unit names it in Also=',
    module: `
      const main = (comment) =>
        file('i-main.service', '[Service]\\nExecStart=/bin/sleep 600\\n' + comment + WANTED + 'Also=i-once.service\\n');
      await manager.install([main(''), counter('i-once.service')]);

      await manager.install([main('# new\\n'), counter('i-once.service')]);

      assert.equal(await runs('i-once.service'), 1);
      assert.equal(await links.state('i-once.service'), 'enabled');
    `,
  },
  {
    behavior:
      'install() leaves a unit that refuses a stop running, and uninstall() ends it',
    module: `
      const refuses = (seconds) =>
        file('rs.service', '[Unit]\\nRefuseManualStop=yes\\n' + sleeper('rs.service', WANTED, seconds).text);
      await manager.install([refuses(600), sleeper('ok.service')]);

      await manager.install([refuses(700), sleeper('ok.service', WANTED, 700)]);

      assert.equal(await stateOf('rs.service'), 'active enabled');
      assert.equal(await program('rs.service'), '600');
      assert.equal(await program('ok.service'), '700');
      await manager.uninstall(['rs.service', 'ok.service']);
      const { LoadState, ActiveState } = await factsOf('rs.service');
      assert.equal(LoadState + ' ' + ActiveState, 'not-found inactive');
    `,
  },
  {
    behavior:
      'install() rejects for a symlink, a mask of each form and an empty text, and changes nothing',
    module: `
      await manager.install([sleeper('here.service')]);
      const before = await factsOf('here.service');
      await writeFile(scratch + '/linked.service', sleeper('linked.service').text);
      await symlink(scratch + '/linked.service', folder + '/linked.service');
      await symlink(scratch + '/gone.service', folder + '/dangling.service');
      await symlink('../../../../../../../../dev/null', folder + '/relative.service');
      await writeFile(folder + '/empty.service', '');
      const entries = await readdir(folder, { recursive: true });

      for (const [name, type] of [
        ['linked.service', UnitLinkedError],
        ['dangling.service', UnitLinkedError],
        ['relative.service', UnitMaskedError],
        ['empty.service', UnitMaskedError],
      ])
        await assert.rejects(
          manager.install([sleeper('here.service', WANTED, 700), sleeper(name)]),
          (error) => error instanceof type && error.unit === name,
        );
      await assert.rejects(manager.install([sleeper('here.service', WANTED, 700), file('void.service', '')]), RangeError);

      assert.deepEqual(await readdir(folder, { recursive: true }), entries);
      assert.deepEqual(await factsOf('here.service'), before);
      assert.deepEqual(await manager.installed(), ['here.service']);
      // Only a link that points at nothing goes: nobody has a unit of that name.
      await manager.uninstall(['linked.service', 'dangling.service', 'relative.service', 'empty.service']);
      assert.deepEqual(
        await readdir(folder, { recursive: true }),
        entries.filter((name) => name !== 'dangling.service'),
      );
    `,
  },
  {
    behavior:
      'install() rejects each time while an enable fails, and the units run from their new files',
    module: `
      const files = (alias) => [sleeper('e1.service', WANTED + alias, 700), sleeper('e2.service', WANTED, 700)];
      await manager.install([sleeper('e1.service'), sleeper('e2.service')]);

      for (let call = 0; call < 2; call++) {
        await assert.rejects(
          manager.install(files('Alias=x.timer\\n')),
          (error) => error instanceof ProgramFailedError && error.stderr.includes('e1.service'),
        );
        for (const name of ['e1.service', 'e2.service']) assert.equal(await program(name), '700');
      }

      await manager.install(files(''));
      assert.equal(await stateOf('e1.service'), 'active enabled');
      assert.equal(await stateOf('e2.service'), 'active enabled');
    `,
  },
  ...inParts({
    behavior:
      'an install that is killed after any change is finished by the same install',
    module: `
      const gains = (seconds, install) => sleeper('gains.service', install, seconds);
      const old = [held(600), holder(600), gains(600, '')];
      const files = [held(700), holder(700), gains(700, WANTED)];
      const changes = await eachKill(async (after) => {
        await manager.install(old);
        await new Service(manager, 'gains.service').start();
        const changesMade = changesOf('install', after, files);

        await manager.install(files);

        for (const { name, text } of files) {
          assert.equal(await readFile(folder + '/' + name, 'utf8'), text);
          assert.equal(await stateOf(name), 'active enabled', name + ' after ' + after);
          assert.equal(await program(name), '700', name + ' after ' + after);
          assert.equal(await isStale(name), false);
        }
        await manager.uninstall(files.map(({ name }) => name));
        assert.deepEqual(await leftOf('b-held', 'z-up', 'gains'), []);
        return changesMade;
      });
      assert.ok(changes >= 10, String(changes));
    `,
  }),
  ...inParts({
    behavior:
      'uninstall() ends what a killed install or uninstall left, and a unit and a link with no file',
    module: `
      const names = ['b-held.service', 'z-up.service'];
      const isGone = async (label) => {
        assert.deepEqual(await leftOf('b-held', 'z-up'), [], label);
        for (const name of names) {
          const { LoadState, ActiveState } = await factsOf(name);
          assert.equal(LoadState + ' ' + ActiveState, 'not-found inactive', label + ' ' + name);
        }
      };
      for (const work of ['install', 'uninstall']) {
        const changes = await eachKill(async (after) => {
          await manager.install([held(600), holder(600)]);
          const changesMade = changesOf(work, after, work === 'install' ? [held(700), holder(700)] : names);
          await manager.uninstall(names);
          await isGone(work + ' after ' + after);
          return changesMade;
        });
        assert.ok(changes >= 4, String(changes));
      }

      await manager.install([held(600), holder(600)]);
      for (const name of names) await rm(folder + '/' + name);
      await manager.reload();
      assert.equal((await factsOf('b-held.service')).ActiveState, 'active');
      await manager.uninstall(names);
      await isGone('no file');
    `,
  }),
  {
    behavior:
      'uninstall() leaves nothing running that another unit of the call started, or whose trigger is true',
    module: `
      await writeFile(scratch + '/go', '');
      const files = [
        sleeper('a-note.service', ''),
        file('job.service', '[Unit]\\nOnSuccess=a-note.service\\n' + sleeper('job.service').text),
        held(600, ''),
        holder(600),
        sleeper('watched.service', ''),
        file('watched.path', '[Path]\\nPathExists=' + scratch + '/go\\n' + WANTED),
      ];
      const names = files.map(({ name }) => name);
      await manager.install(files);
      await waitForState(new Service(manager, 'watched.service'), { activeState: 'active' });

      await manager.uninstall(names);

      await delay(500);
      assert.deepEqual(await manager.units({ patterns: names }), []);
      assert.deepEqual(await leftOf('a-note', 'job', 'b-held', 'z-up', 'watched'), []);
    `,
  },
  {
    behavior:
      'uninstall() stops a unit with no file also when another one ends just before the stop',
    module: `
      const names = ['ends.service', 'stays.service'];
      await manager.install(names.map((name) => sleeper(name, '')));
      for (const name of names) {
        await new Service(manager, name).start();
        await rm(folder + '/' + name);
      }
      await manager.reload();
      const systemctl = manager.systemctl.bind(manager);
      let stops = 0;
      manager.systemctl = async (args, options) => {
        if (args[0] === 'stop' && ++stops === 1) await systemctl(['stop', '--', 'ends.service']);
        return systemctl(args, options);
      };

      await manager.uninstall(names);

      assert.notEqual(stops, 0);
      for (const name of names) {
        const { LoadState, ActiveState } = await factsOf(name);
        assert.equal(LoadState + ' ' + ActiveState, 'not-found inactive', name);
      }
    `,
  },
  {
    behavior:
      'uninstall() of a template keeps an instance with a file of its own, and install() starts an instance whose text begins with a dot',
    module: `
      await manager.install([sleeper('k@.service'), sleeper('k@own.service'), sleeper('k@.conf.service')]);
      await links.enable(['k@on.service']);
      await new Service(manager, 'k@on.service').start();
      assert.equal(await stateOf('k@.conf.service'), 'active enabled');
      const own = await factsOf('k@own.service');

      await manager.uninstall(['k@.service']);

      assert.deepEqual(await factsOf('k@own.service'), own);
      assert.equal(await links.state('k@own.service'), 'enabled');
      assert.equal((await factsOf('k@on.service')).LoadState, 'not-found');
      assert.deepEqual(await leftOf('k@on', 'k@.service'), []);
      assert.deepEqual(await manager.installed(), ['k@.conf.service', 'k@own.service']);
    `,
  },
  {
    behavior:
      'the next call removes the draft of a write that was killed, and no other file',
    module: `
      await manager.install([sleeper('here.service')]);
      const draft = (name) => name + '.' + crypto.randomUUID() + '.tmp';
      const others = [draft('other.service'), 'here.service.mine.tmp'];
      for (const name of [draft('here.service'), draft('gone.service'), ...others]) await writeFile(folder + '/' + name, '');

      await manager.install([sleeper('here.service')]);
      await manager.uninstall(['gone.service']);

      const left = (await readdir(folder)).filter((name) => name.endsWith('.tmp'));
      assert.deepEqual(left.toSorted(), others.toSorted());
    `,
  },
  {
    behavior:
      'an install and an uninstall at the same time run one after the other, in one process and in two',
    module: `
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      const name = 'm6.service';
      const isWhole = async () => {
        const facts = await factsOf(name);
        const is = [facts.LoadState, facts.ActiveState, facts.UnitFileState].join(' ');
        const files = await leftOf('m6');
        assert.ok(
          (is === 'loaded active enabled' && files.length === 2) || (is === 'not-found inactive ' && files.length === 0),
          is + ' ' + files,
        );
      };
      const other = (work, args) =>
        spawn(process.execPath, ['--input-type=module', '--eval', \`
          import { SystemManager, UserManager } from '@zukhruf/systemd';
          const options = { env: process.env, clock: globalThis };
          const manager = process.getuid() === 0 ? new SystemManager(options) : new UserManager(options);
          await manager.\${work}(\${JSON.stringify(args)});
        \`], { stdio: 'inherit' });
      for (let round = 0; round < 6; round++) {
        await manager.install([sleeper(name)]);
        await Promise.all([manager.uninstall([name]), delay(round * 20).then(() => manager.install([sleeper(name)]))]);
        await isWhole();
        const uninstall = other('uninstall', [name]);
        await Promise.all([once(uninstall, 'exit'), delay(round * 40).then(() => manager.install([sleeper(name)]))]);
        assert.equal(uninstall.exitCode, 0);
        await isWhole();
      }

      // A signal ends the wait for the lock.
      const slow = file('slow.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sleep 2\\n' + WANTED);
      const first = manager.install([slow]);
      await delay(700);
      await assert.rejects(manager.install([sleeper('late.service')], { signal: AbortSignal.timeout(200) }), { name: 'TimeoutError' });
      assert.equal(await isThere(folder + '/late.service'), false);
      await first;
      assert.equal(await stateOf('slow.service'), 'inactive enabled');
    `,
  },
  {
    behavior:
      'uninstall() waits while another process holds the lock, and does its work after that process',
    module: `
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      const slow = file('slow.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sh -c "until test -e ' + scratch + '/go; do sleep 0.1; done"\\n' + WANTED);
      const other = spawn(process.execPath, ['--input-type=module', '--eval', \`
        import { SystemManager, UserManager } from '@zukhruf/systemd';
        const options = { env: process.env, clock: globalThis };
        const manager = process.getuid() === 0 ? new SystemManager(options) : new UserManager(options);
        await manager.install(\${JSON.stringify([slow, sleeper('m.service')])});
      \`], { stdio: 'inherit' });
      const exit = once(other, 'exit');
      await waitForState(new Service(manager, 'slow.service'), { activeState: 'activating' });

      await assert.rejects(manager.uninstall(['m.service'], { signal: AbortSignal.timeout(3000) }), { name: 'TimeoutError' });
      assert.deepEqual(await manager.installed(), ['m.service', 'slow.service']);
      const uninstall = manager.uninstall(['m.service']);
      await writeFile(scratch + '/go', '');
      await uninstall;

      assert.deepEqual(await exit, [0, null]);
      assert.equal(await stateOf('slow.service'), 'inactive enabled');
      assert.equal((await factsOf('m.service')).LoadState, 'not-found');
      assert.deepEqual(await leftOf('m.service'), []);
    `,
  },
  {
    behavior:
      'install() with runtime rejects each time beside a file, an alias or a dead link in the folder that stays, writes nothing, and that unit goes on running',
    module: `
      await manager.install([sleeper('two.service'), sleeper('two@.service')]);
      await links.enable(['two@on.service']);
      await symlink('two.service', folder + '/alias.service');
      await symlink('nowhere.service', folder + '/dead.service');
      await mkdir(runtime, { recursive: true });
      const before = await factsOf('two.service');
      const brief = { runtime: true };

      for (const name of ['two.service', 'two@.service', 'alias.service', 'dead.service'])
        for (let call = 0; call < 2; call++)
          await assert.rejects(
            manager.install([sleeper('beside.service'), sleeper(name, WANTED, 700)], brief),
            (error) =>
              error instanceof UnitShadowedError && error.unit === name && error.by === folder + '/' + name && error.message.includes(folder),
          );

      assert.deepEqual(await readdir(runtime, { recursive: true }), []);
      assert.deepEqual(await factsOf('two.service'), before);
      assert.equal(await isThere(kept + '/unfinished'), false);
      // An instance with a file of its own wins over the template of each folder.
      await manager.install([sleeper('two@own.service', WANTED, 700)], brief);
      assert.equal(await program('two@own.service'), '700');
      // A link to the file of the call is another name for it.
      await symlink(runtime + '/named.service', folder + '/named.service');
      await manager.install([sleeper('named.service', '')], brief);
      assert.equal((await factsOf('named.service')).LoadState, 'loaded');

      await manager.uninstall(['two.service'], brief);
      assert.deepEqual(await factsOf('two.service'), before);
    `,
  },
  {
    behavior:
      'install() rejects beside a transient unit of that name, which goes on running, and resolves when it ended',
    module: `
      import { execFileSync } from 'node:child_process';
      execFileSync('systemd-run', [...(isRoot ? [] : ['--user']), '--quiet', '--unit=job.service', 'sleep', '555']);
      const before = await factsOf('job.service');

      await assert.rejects(
        manager.install([sleeper('job.service')]),
        (error) => error instanceof UnitShadowedError && error.by.endsWith('/systemd/transient/job.service'),
      );
      assert.equal(await isThere(folder + '/job.service'), false);
      assert.deepEqual(await factsOf('job.service'), before);

      await new Service(manager, 'job.service').stop();
      await manager.install([sleeper('job.service')]);
      assert.equal(await stateOf('job.service'), 'active enabled');
    `,
  },
  {
    behavior:
      'installDropIns() changes one unit, the instances of a template, the units of a name prefix, of a type and of a vendor, and a second call only reloads',
    module: `
      await manager.install([sleeper('own.service'), sleeper('foo-bar.service', ''), sleeper('t@.service', '')]);
      const running = ['own.service', 'foo-bar.service', 't@x.service'];
      for (const name of running.slice(1)) await new Service(manager, name).start();
      const before = await Promise.all(running.map(factsOf));
      const vendors = 'systemd-tmpfiles-clean.timer';
      const files = [
        new DropInFile({ manager: 'any', unit: 'own.service', name: '10-a.conf', Unit: { Description: 'one unit' } }),
        named('foo-.service', '10-p.conf', 'a prefix'),
        named('own.service', '20 100% b.conf', 'the last file'),
        named('service', '05-s.conf', 'a type'),
        named('t@.service', '10-t.conf', 'a template'),
        named(vendors, '10-v.conf', 'of a vendor'),
      ];
      process.umask(0o077);

      await manager.installDropIns(files);

      const names = [...running, vendors];
      const words = (await Promise.all(names.map(loadedFrom))).map(({ Description }) => Description);
      assert.deepEqual(words, ['the last file', 'a prefix', 'a template', 'of a vendor']);
      for (const { unit, name, text } of files) {
        assert.equal(await readFile(pathOf(unit, name), 'utf8'), text);
        assert.equal((await stat(pathOf(unit, name))).mode & 0o777, 0o644);
        assert.equal((await stat(folder + '/' + unit + '.d')).mode & 0o777, 0o755);
      }
      for (const name of names) assert.equal(await isStale(name), false);
      assert.deepEqual(await Promise.all(running.map(factsOf)), before);
      const sorted = (ids) => ids.map(({ unit, name }) => unit + ' ' + name).toSorted();
      assert.deepEqual(sorted(await manager.installedDropIns()), sorted(files));

      const { mtimeMs } = await stat(pathOf('own.service', '10-a.conf'));
      const verbs = watchVerbs();
      await manager.installDropIns(files);
      assert.deepEqual(verbs, ['daemon-reload']);
      assert.equal((await stat(pathOf('own.service', '10-a.conf'))).mtimeMs, mtimeMs);

      await manager.uninstallDropIns(await manager.installedDropIns());
      assert.deepEqual(await manager.installedDropIns(), []);
      for (const name of names) assert.equal((await loadedFrom(name)).DropInPaths, '');
      assert.deepEqual(await Promise.all(running.map(factsOf)), before);
    `,
  },
  {
    behavior:
      'installDropIns() gives a service that runs its new limits at once, and the rest at its next start',
    module: `
      await manager.install([sleeper('own.service')]);
      const { MainPID } = await sleepOf('own.service');
      const group = (await readFile('/proc/' + MainPID + '/cgroup', 'utf8')).trim().split('::')[1];
      const limit = async () => (await readFile('/sys/fs/cgroup' + group + '/memory.max', 'utf8')).trim();
      const environment = async () => readFile('/proc/' + (await sleepOf('own.service')).MainPID + '/environ', 'utf8');

      await manager.installDropIns([
        { ...named('own.service', '10-a.conf', ''), text: '[Service]\\nMemoryMax=64M\\nEnvironment=WORD=new\\n' },
      ]);

      await waitFor(async () => assert.equal(await limit(), '67108864'));
      assert.equal((await factsOf('own.service')).MainPID, MainPID);
      assert.doesNotMatch(await environment(), /WORD=new/);
      await new Service(manager, 'own.service').tryRestart();
      assert.match(await environment(), /WORD=new/);
    `,
  },
  {
    behavior:
      'installDropIns() and uninstallDropIns() start, enable and disable nothing, and the next install() does not start a unit that only a drop-in gave an [Install]',
    module: `
      const files = [sleeper('own.service'), sleeper('gains.service', '')];
      await manager.install(files);
      const before = await factsOf('own.service');
      const verbs = watchVerbs();
      const wanted = { ...named('gains.service', '10-i.conf', ''), text: WANTED };

      await manager.installDropIns([named('own.service', '10-a.conf', 'changed'), wanted]);
      assert.deepEqual(await factsOf('own.service'), before);
      assert.equal(await stateOf('gains.service'), 'inactive disabled');
      await manager.uninstallDropIns([{ unit: 'own.service', name: '10-a.conf' }]);
      assert.deepEqual(await factsOf('own.service'), before);
      assert.deepEqual(verbs, ['daemon-reload', 'daemon-reload']);

      await manager.install(files);
      assert.equal(await stateOf('gains.service'), 'inactive disabled');
      assert.deepEqual(await factsOf('own.service'), before);

      await links.enable(['gains.service']);
      await manager.uninstallDropIns([wanted]);
      assert.equal(await stateOf('gains.service'), 'inactive enabled');
      await manager.uninstall(['gains.service']);
      assert.deepEqual(await leftOf('gains.service'), ['gains.service.d']);
    `,
  },
  {
    behavior:
      'installDropIns() rejects for a symlink at a drop-in or at its folder and changes nothing, and uninstallDropIns() leaves both',
    module: `
      await manager.install([sleeper('own.service')]);
      await manager.installDropIns([named('own.service', '10-a.conf', 'old')]);
      await mkdir(scratch + '/elsewhere');
      await writeFile(scratch + '/elsewhere/10-a.conf', '[Unit]\\nDescription=elsewhere\\n');
      await symlink('/dev/null', pathOf('own.service', '20-null.conf'));
      await symlink(scratch + '/elsewhere/10-a.conf', pathOf('own.service', '30-linked.conf'));
      await symlink(scratch + '/gone.conf', pathOf('own.service', '40-dangling.conf'));
      await symlink(scratch + '/elsewhere', folder + '/linked.service.d');
      await symlink('/dev/null', folder + '/null.service.d');
      const entries = await readdir(folder, { recursive: true });
      const taken = [
        { unit: 'own.service', name: '20-null.conf' },
        { unit: 'own.service', name: '30-linked.conf' },
        { unit: 'own.service', name: '40-dangling.conf' },
        { unit: 'linked.service', name: '10-a.conf' },
        { unit: 'linked.service', name: 'new.conf' },
        { unit: 'null.service', name: '10-a.conf' },
      ];

      for (const { unit, name } of taken)
        await assert.rejects(
          manager.installDropIns([named('own.service', '10-a.conf', 'new'), named('new.service', '10-a.conf', 'new'), named(unit, name, 'new')]),
          (error) => error instanceof DropInLinkedError && error.dropIn.unit === unit && error.dropIn.name === name && error.path === pathOf(unit, name),
        );
      await manager.uninstallDropIns(taken);

      assert.deepEqual(await readdir(folder, { recursive: true }), entries);
      assert.deepEqual(await readdir(scratch + '/elsewhere'), ['10-a.conf']);
      assert.match(await readFile(pathOf('own.service', '10-a.conf'), 'utf8'), /=old/);
      assert.deepEqual(await manager.installedDropIns(), [{ unit: 'own.service', name: '10-a.conf' }]);
    `,
  },
  {
    behavior:
      'an empty drop-in hides one of its name in /run, one in the folder that stays hides it too, and an install of one that is hidden rejects and writes nothing',
    module: `
      await manager.install([sleeper('own.service')]);
      const brief = { runtime: true };
      const word = async () => (await loadedFrom('own.service')).Description;
      const id = { unit: 'own.service', name: '10-a.conf' };
      await manager.installDropIns([named('own.service', '10-a.conf', 'brief')], brief);
      assert.equal(await word(), 'brief');
      assert.equal(await isThere(folder + '/own.service.d'), false);

      await manager.installDropIns([{ ...named('own.service', '10-a.conf', ''), text: '' }]);
      assert.equal(await word(), 'own.service');
      assert.deepEqual(await manager.installedDropIns(), [id]);

      await manager.installDropIns([named('own.service', '10-a.conf', 'stays')]);
      assert.equal(await word(), 'stays');
      await manager.uninstallDropIns([id]);
      assert.equal(await word(), 'brief');
      await manager.uninstallDropIns([id], brief);
      assert.equal(await word(), 'own.service');
      assert.deepEqual(await manager.installedDropIns(brief), []);

      for (const unit of ['own.service', 't@.service', 'foo-.service', 'service']) {
        await manager.installDropIns([named(unit, '10-a.conf', 'stays')]);
        await symlink('/dev/null', pathOf(unit, '20-null.conf'));
        await symlink('/nowhere', pathOf(unit, '30-dead.conf'));
        for (const name of ['10-a.conf', '20-null.conf', '30-dead.conf'])
          await assert.rejects(
            manager.installDropIns([named('new.service', '10-a.conf', 'new'), named(unit, name, 'hidden')], brief),
            (error) =>
              error instanceof DropInShadowedError && error.dropIn.unit === unit && error.dropIn.name === name && error.by === pathOf(unit, name),
          );
      }
      assert.deepEqual(await manager.installedDropIns(brief), []);
      await manager.installDropIns([named('own.service', '40-free.conf', 'free')], brief);
      assert.equal(await word(), 'free');
    `,
  },
  {
    behavior:
      'installDropIns() resolves for a unit that is not there and for a text that systemd refuses, and the next start says why',
    module: `
      await manager.install([sleeper('own.service')]);
      const before = await factsOf('own.service');

      await manager.installDropIns([
        named('later.service', '10-a.conf', 'came later'),
        { ...named('own.service', '10-a.conf', ''), text: '[Service]\\nExecStart=/bin/true\\n' },
      ]);

      assert.deepEqual(await factsOf('own.service'), { ...before, LoadState: 'bad-setting' });
      await assert.rejects(new Service(manager, 'own.service').restart(), (error) => error instanceof UnitRefusedError && error.loadError !== '');
      await manager.uninstallDropIns([{ unit: 'own.service', name: '10-a.conf' }]);
      assert.deepEqual(await factsOf('own.service'), before);
      await manager.install([sleeper('later.service')]);
      assert.equal((await loadedFrom('later.service')).Description, 'came later');
    `,
  },
  {
    behavior:
      'uninstallDropIns() removes the drop-ins of its names and their drafts and no other file, and uninstall() leaves each drop-in',
    module: `
      await manager.install([sleeper('own.service')]);
      await manager.installDropIns([named('own.service', '10-a.conf', 'first'), named('own.service', '20-b.conf', 'second')]);
      const draft = (name) => name + '.' + crypto.randomUUID() + '.tmp';
      const others = ['.hidden.conf', 'notes.txt', draft('20-b.conf')];
      for (const name of [draft('10-a.conf'), ...others]) await writeFile(pathOf('own.service', name), '');
      await mkdir(pathOf('own.service', '30-folder.conf'));
      await mkdir(folder + '/a b.service.d');
      await writeFile(folder + '/a b.service.d/10-a.conf', '');
      await writeFile(folder + '/outside.conf', '');
      await writeFile(folder + '/file.service.d', '');
      assert.deepEqual((await manager.installedDropIns()).map(({ name }) => name), ['10-a.conf', '20-b.conf']);

      for (let call = 0; call < 2; call++)
        await manager.uninstallDropIns([
          { unit: 'own.service', name: '10-a.conf' },
          { unit: 'own.service', name: '30-folder.conf' },
          { unit: 'own.service', name: '.hidden.conf' },
          { unit: 'own.service', name: '../outside.conf' },
          { unit: 'a b.service', name: '10-a.conf' },
          { unit: 'file.service', name: '10-a.conf' },
          { unit: 'nope.service', name: '10-a.conf' },
        ]);

      const { Description, DropInPaths } = await loadedFrom('own.service');
      // systemd lists the folder too.
      assert.equal(Description + ' ' + DropInPaths, 'second ' + pathOf('own.service', '20-b.conf') + ' ' + pathOf('own.service', '30-folder.conf'));
      assert.deepEqual((await readdir(folder + '/own.service.d')).toSorted(), ['20-b.conf', '30-folder.conf', ...others].toSorted());
      assert.equal(await isThere(folder + '/outside.conf'), true);
      assert.equal(await isThere(folder + '/a b.service.d/10-a.conf'), true);

      // A file is at the place of the second folder.
      await assert.rejects(
        manager.installDropIns([named('own.service', '20-b.conf', 'third'), named('file.service', '10-a.conf', 'new')]),
        { code: 'EEXIST' },
      );
      assert.match(await readFile(pathOf('own.service', '20-b.conf'), 'utf8'), /=second/);

      // systemctl disables no unit with such a folder: "Is a directory".
      await rm(pathOf('own.service', '30-folder.conf'), { recursive: true });
      await manager.uninstall(['own.service']);
      assert.deepEqual(await manager.installedDropIns(), [{ unit: 'own.service', name: '20-b.conf' }]);
      await manager.uninstallDropIns([{ unit: 'own.service', name: '20-b.conf' }]);
      assert.equal(await isThere(folder + '/own.service.d'), true);
    `,
  },
  {
    behavior:
      'installDropIns() and uninstallDropIns() that are killed after any change are finished by the same call, and uninstallDropIns() removes what a killed install left',
    module: `
      ${KILLED}
      await manager.install([sleeper('own.service'), sleeper('foo-bar.service')]);
      const files = (word) => [named('own.service', '10-a.conf', word), named('foo-.service', '10-p.conf', word), named('own.service', '20-b.conf', word)];
      const ids = files('').map(({ unit, name }) => ({ unit, name }));
      const isWhole = async (word, label) => {
        for (const name of ['own.service', 'foo-bar.service']) {
          assert.equal((await loadedFrom(name)).Description, word ?? name, label);
          assert.equal(await isStale(name), false, label);
        }
        const left = await leftOf('10-a.conf', '10-p.conf', '20-b.conf');
        assert.equal(left.length, word === undefined ? 0 : 3, label + ' ' + left);
      };
      const cases = [
        { work: 'installDropIns', args: files('new'), next: () => manager.installDropIns(files('new')), word: 'new', changes: 7 },
        { work: 'installDropIns', args: files('new'), next: () => manager.uninstallDropIns(ids), word: undefined, changes: 7 },
        { work: 'uninstallDropIns', args: ids, next: () => manager.uninstallDropIns(ids), word: undefined, changes: 4 },
      ];
      for (const { work, args, next, word, changes } of cases) {
        let after = 1;
        for (;; after++) {
          await manager.installDropIns(files('old'));
          const wasKilled = killed(work, after, args);
          await next();
          await isWhole(word, work + ' after ' + after);
          if (!wasKilled) break;
        }
        assert.ok(after > changes, String(after));
      }
    `,
  },
  {
    behavior:
      'installDropIns() and uninstallDropIns() wait for a call on the same manager, a signal ends the wait, and calls at the same time leave the result of one',
    module: `
      const slow = file('slow.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sleep 2\\n' + WANTED);
      const first = manager.install([slow, sleeper('own.service', '')]);
      await delay(700);
      const id = { unit: 'own.service', name: '10-a.conf' };
      const late = named('own.service', '10-a.conf', 'late');
      await assert.rejects(manager.installDropIns([late], { signal: AbortSignal.timeout(200) }), { name: 'TimeoutError' });
      await assert.rejects(manager.uninstallDropIns([id], { signal: AbortSignal.timeout(200) }), { name: 'TimeoutError' });
      assert.equal(await isThere(folder + '/own.service.d'), false);
      await first;

      const pair = (word) => [named('own.service', '10-a.conf', word), named('own.service', '20-b.conf', word)];
      for (let round = 0; round < 6; round++) {
        await Promise.all([
          manager.installDropIns(pair('one')),
          manager.installDropIns(pair('two')),
          manager.uninstallDropIns(pair('')),
        ]);
        const texts = await Promise.all(
          (await manager.installedDropIns()).map(({ unit, name }) => readFile(pathOf(unit, name), 'utf8')),
        );
        assert.ok(texts.length === 0 || (texts.length === 2 && texts[0] === texts[1]), texts.join());
        const { Description } = await loadedFrom('own.service');
        assert.equal(Description, texts.length === 0 ? 'own.service' : texts[0].split('=')[1].trim());
      }

      const reason = new Error('enough');
      const signal = AbortSignal.abort(reason);
      const isReason = (error) => error === reason;
      const left = await leftOf('10-a.conf', '20-b.conf');
      await assert.rejects(manager.installDropIns([late], { signal }), isReason);
      await assert.rejects(manager.uninstallDropIns([id], { signal }), isReason);
      await assert.rejects(manager.installedDropIns({ signal }), isReason);
      assert.deepEqual(await leftOf('10-a.conf', '20-b.conf'), left);
    `,
  },
  {
    behavior:
      'install() finishes a running unit whose new [Install] has only Also=, after a call that failed for another unit',
    module: `
      const only = sleeper('c.service', '[Install]\\nAlso=o.service\\n', 700);
      await manager.install([sleeper('c.service', ''), sleeper('o.service')]);
      await new Service(manager, 'c.service').start();
      await assert.rejects(manager.install([only, sleeper('o.service'), REFUSED]), UnitRefusedError);
      assert.equal(await stateOf('c.service'), 'active indirect');
      assert.equal(await program('c.service'), '600');

      await manager.install([only, sleeper('o.service')]);

      assert.equal(await program('c.service'), '700');
      const { InvocationID } = await factsOf('c.service');
      await manager.install([only, sleeper('o.service')]);
      assert.equal((await factsOf('c.service')).InvocationID, InvocationID);
    `,
  },
  {
    behavior:
      'install() finishes a unit that a call left unfinished, also when the Also= of another call enabled it since',
    module: `
      const changed = [sleeper('c.service', WANTED, 700), counter('once.service', '# new\\n')];
      await manager.install([sleeper('c.service'), counter('once.service')]);
      await assert.rejects(manager.install([...changed, REFUSED]), UnitRefusedError);
      await manager.install([sleeper('m.service', WANTED + 'Also=c.service once.service\\n')]);
      assert.equal(await stateOf('c.service'), 'active enabled');
      assert.equal(await program('c.service'), '600');

      await manager.install(changed);

      assert.equal(await program('c.service'), '700');
      assert.equal(await runs('once.service'), 2);
    `,
  },
  {
    behavior:
      'the list of the unfinished units keeps the names of each call until an install finishes the unit or an uninstall() removes it, and only the owner reads it',
    module: `
      const unfinished = async () => ((await isThere(kept + '/unfinished')) ? (await readFile(kept + '/unfinished', 'utf8')).split('\\n').toSorted() : []);
      process.umask(0);
      await assert.rejects(manager.install([sleeper('a.service'), sleeper('static.service', ''), REFUSED]), UnitRefusedError);
      assert.deepEqual(await unfinished(), ['a.service', 'refused.service']);
      assert.equal((await stat(kept)).mode & 0o777, 0o700);

      await assert.rejects(manager.install([sleeper('b.service'), REFUSED]), UnitRefusedError);
      await manager.install([sleeper('c.service')]);
      assert.deepEqual(await unfinished(), ['a.service', 'b.service', 'refused.service']);
      await manager.install([sleeper('a.service')]);
      assert.deepEqual(await unfinished(), ['b.service', 'refused.service']);
      await manager.uninstall(['b.service', 'refused.service']);
      assert.deepEqual(await unfinished(), []);
    `,
  },
  {
    behavior:
      'install() of a template whose Also= names a unit of the call enables no unit whose start failed',
    module: `
      const template = sleeper('t@.service', WANTED + 'Also=c.service\\n');
      await manager.install([template, sleeper('c.service')]);
      await links.enable(['t@x.service']);

      await assert.rejects(
        manager.install([template, file('c.service', '[Service]\\nType=oneshot\\nExecStart=/bin/false\\n' + WANTED)]),
        ProgramFailedError,
      );

      assert.equal(await stateOf('c.service'), 'failed disabled');
    `,
  },
  ...inParts({
    behavior:
      'an install with a template, a unit with only Also= and one that loses its [Install], killed after any change, is finished by the same install',
    module: `
      const set = (seconds) => [
        sleeper('t@.service', WANTED + 'Also=c.service\\n', seconds),
        sleeper('c.service', WANTED, seconds),
        sleeper('only.service', '[Install]\\nAlso=c.service\\n', seconds),
        sleeper('loses.service', seconds === 700 ? '' : WANTED, seconds),
      ];
      const changes = await eachKill(async (after) => {
        await manager.install(set(600));
        await links.enable(['t@x.service']);
        const changesMade = changesOf('install', after, set(700));

        await manager.install(set(700));

        assert.equal(await stateOf('c.service'), 'active enabled', 'after ' + after);
        assert.equal(await program('c.service'), '700', 'after ' + after);
        assert.equal(await stateOf('only.service'), 'active indirect', 'after ' + after);
        assert.equal(await program('only.service'), '700', 'after ' + after);
        assert.equal(await stateOf('loses.service'), 'inactive static', 'after ' + after);
        assert.equal(await links.state('t@x.service'), 'enabled', 'after ' + after);
        assert.equal(await isThere(kept + '/unfinished'), false, 'after ' + after);
        await manager.uninstall(set(700).map(({ name }) => name));
        return changesMade;
      });
      assert.ok(changes >= 12, String(changes));
    `,
  }),
  {
    behavior:
      'install() of a template finishes the links of its enabled instances after a call that ended before that, and takes them away with the section',
    module: `
      const template = (install) => sleeper('t@.service', install);
      const linksOf = () => leftOf('t@on.service', 't@by.service');
      await manager.install([template(WANTED)]);
      await links.enable(['t@on.service']);
      await links.addWants('timers.target', ['t@by.service']);
      const next = template('[Install]\\nWantedBy=paths.target\\n');
      await assert.rejects(manager.install([next, REFUSED]), UnitRefusedError);
      assert.deepEqual((await linksOf()).toSorted(), ['timers.target.wants/t@by.service', 'timers.target.wants/t@on.service']);

      await manager.install([next]);

      assert.deepEqual((await linksOf()).toSorted(), ['paths.target.wants/t@by.service', 'paths.target.wants/t@on.service']);
      await manager.install([template('')]);
      assert.deepEqual(await linksOf(), []);
    `,
  },
  {
    behavior:
      'install() of a file with no [Install] over a unit of a vendor that has one stops that unit and removes its link',
    module: `
      const vendors = isRoot ? '/usr/lib/systemd/system' : '/home/runner/.local/share/systemd/user';
      await mkdir(vendors, { recursive: true });
      await writeFile(vendors + '/shipped.service', sleeper('shipped.service').text);
      await manager.reload();
      await links.enable(['shipped.service']);
      await new Service(manager, 'shipped.service').start();
      assert.equal(await stateOf('shipped.service'), 'active enabled');

      await manager.install([sleeper('shipped.service', '')]);

      assert.equal(await stateOf('shipped.service'), 'inactive static');
      assert.equal(await isThere(folder + '/timers.target.wants/shipped.service', lstat), false);
    `,
  },
  {
    behavior:
      'install() of a changed service with no [Install] gives it each command after the one that runs from the new file, and a command that is gone ends the list with success',
    module: `
      const started = (word) => '/bin/sh -c "touch ' + scratch + '/' + word + '"';
      const waits = (word) => '/bin/sh -c "touch ' + scratch + '/' + word + '; until test -e ' + scratch + '/' + word + '-go; do sleep 0.1; done"';
      const job = (name, ...commands) =>
        file(name, '[Service]\\nType=oneshot\\n' + commands.map((command) => 'ExecStart=' + command + '\\n').join('') + 'ExecStopPost=' + started(name + '-' + commands.length) + '\\n');
      const cases = [
        { name: 'goes.service', old: [waits('goes'), started('goes-old')], next: [waits('goes'), started('goes-new'), started('goes-last')], ran: ['goes-new', 'goes-last', 'goes.service-3'] },
        { name: 'skips.service', old: [waits('skips'), started('skips-old')], next: [started('skips-new')], ran: ['skips.service-1'] },
      ];
      for (const { name, old, next, ran } of cases) {
        const service = new Service(manager, name);
        const word = name.replace('.service', '');
        await manager.install([job(name, ...old)]);
        await service.start({ noBlock: true });
        await waitFor(() => access(scratch + '/' + word));

        await manager.install([job(name, ...next)]);

        await writeFile(scratch + '/' + word + '-go', '');
        await waitForState(service, { activeState: 'inactive' });
        assert.deepEqual((await readdir(scratch)).filter((path) => path.startsWith(word) && path !== word && path !== word + '-go').toSorted(), ran.toSorted());
        assert.equal((await service.show(['Result'])).Result, 'success');
      }
    `,
  },
  {
    behavior:
      'install() of a changed unit with no [Install] leaves it running and keeps the link that addWants() made',
    module: `
      await manager.install([sleeper('w.service', '')]);
      await links.addWants('timers.target', ['w.service']);
      await new Service(manager, 'w.service').start();
      const before = await factsOf('w.service');
      assert.equal(before.UnitFileState, 'enabled');

      // The first is no header: a "\\" joins the line to the one before it.
      for (const end of ['Environment=A=b\\\\\\n[Install]\\nWantedBy=paths.target\\n', '#[Install]\\n', ''])
        await manager.install([sleeper('w.service', end, 700)]);

      assert.deepEqual(await factsOf('w.service'), before);
      assert.equal(await isThere(folder + '/timers.target.wants/w.service', lstat), true);
      // systemd takes the spaces, and a carriage return for the end of a line.
      await manager.install([sleeper('w.service', ' [Install]\\t\\r\\nWantedBy=paths.target\\r\\n', 700)]);
      assert.equal(await program('w.service'), '700');
      assert.equal(await isThere(folder + '/paths.target.wants/w.service', lstat), true);
    `,
  },
  ...[
    { name: 'LF', end: '\n' },
    { name: 'CR', end: '\r' },
    { name: 'NUL', end: '\0' },
    { name: 'CR LF', end: '\r\n' },
    { name: 'LF CR', end: '\n\r' },
    { name: 'LF NUL', end: '\n\0' },
    { name: 'CR NUL', end: '\r\0' },
    { name: 'CR LF NUL', end: '\r\n\0' },
    { name: 'LF CR NUL', end: '\n\r\0' },
  ].map(({ name, end }) => ({
    behavior: `install() takes ${name} for one end of a line, as systemd does: a "\\" before it joins an [Install] header to its line, and a "\\" before two of them does not`,
    module: `
      const END = ${JSON.stringify(end)};
      const INSTALL = '[Install]\\nWantedBy=paths.target\\n';
      const isLinked = () => isThere(folder + '/paths.target.wants/w.service', lstat);
      await manager.install([sleeper('w.service', '')]);
      await new Service(manager, 'w.service').start();

      await manager.install([sleeper('w.service', 'Environment=A=b\\\\' + END + INSTALL, 700)]);
      assert.equal(await program('w.service'), '600');
      assert.equal(await stateOf('w.service'), 'active static');
      assert.equal(await isLinked(), false);

      await manager.install([sleeper('w.service', 'Environment=A=b' + END + INSTALL, 800)]);
      assert.equal(await program('w.service'), '800');
      assert.equal(await isLinked(), true);

      await manager.install([sleeper('w.service', '')]);
      await new Service(manager, 'w.service').start();
      assert.equal(await isLinked(), false);
      await manager.install([sleeper('w.service', 'Environment=A=b\\\\' + END + END + INSTALL, 900)]);
      assert.equal(await program('w.service'), '900');
      assert.equal(await isLinked(), true);
    `,
  })),
  {
    behavior:
      'install() finds the [Install] section behind a byte order mark as systemd does: the first mark of a file goes on whatever line it is, and a "#" after it makes no comment',
    module: `
      const text = (before, end, seconds) => {
        const whole = sleeper('w.service', end, seconds);
        return { ...whole, text: before + whole.text };
      };
      const INSTALL = '[Install]\\nWantedBy=paths.target\\n';
      const isLinked = () => isThere(folder + '/paths.target.wants/w.service', lstat);
      await manager.install([sleeper('w.service', '')]);
      await new Service(manager, 'w.service').start();

      // The "\\" joins the header to the line before it, which is no comment.
      await manager.install([text('\\uFEFF# a \\\\\\n' + INSTALL, '', 700)]);
      assert.equal(await program('w.service'), '600');
      assert.equal(await isLinked(), false);

      await manager.install([text('', '\\uFEFF' + INSTALL, 800)]);
      assert.equal(await program('w.service'), '800');
      assert.equal(await isLinked(), true);

      // The second mark stays, so the unit lost its section.
      await manager.install([text('\\uFEFF', '\\uFEFF' + INSTALL, 900)]);
      assert.equal(await stateOf('w.service'), 'inactive static');
      assert.equal(await isLinked(), false);
    `,
  },
  {
    behavior:
      'install() of a service and then its socket, with no order between them, resolves each time',
    module: `
      const set = (seconds, port) => [sleeper('s.service', WANTED, seconds), file('s.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED)];
      const verbs = [];
      const systemctl = manager.systemctl.bind(manager);
      manager.systemctl = (args, options) => {
        if (args[0] === 'restart') verbs.push(args.slice(2));
        return systemctl(args, options);
      };
      for (let round = 0; round < 6; round++) {
        await manager.install(set(600, 7100));
        await manager.install(set(700, 7101));
        assert.equal(await stateOf('s.service'), 'active enabled');
        assert.equal(await stateOf('s.socket'), 'active enabled');
        await manager.uninstall(['s.service', 's.socket']);
      }
      for (const names of verbs) assert.deepEqual(names, ['s.socket', 's.service']);
    `,
  },
  {
    behavior:
      'install() of a changed socket resolves each time while clients keep connecting, and brings back the units that the stop took down',
    module: `
      import { connect } from 'node:net';
      const socket = (word) => file('q.socket', '[Socket]\\nListenStream=127.0.0.1:7110\\n# ' + word + '\\n' + WANTED);
      const service = sleeper('q.service', '');
      const after = (name, unit) => file(name, '[Unit]\\n' + unit + sleeper(name, '').text);
      const outside = [
        after('requires.service', 'Requires=q.service\\nAfter=q.service\\n'),
        after('bound.service', 'BindsTo=q.service\\nAfter=q.service\\n'),
        after('part.service', 'PartOf=q.service\\n'),
        after('door.service', 'Requires=q.socket\\n'),
        after('second.service', 'Requires=requires.service\\n'),
      ];
      const idle = after('idle.service', 'Requires=q.service\\n');
      await manager.install([socket('old'), service, ...outside, idle]);
      for (const { name } of outside) await new Service(manager, name).start();
      const clients = setInterval(() => {
        const client = connect(7110, '127.0.0.1');
        client.on('error', () => {});
        setTimeout(() => client.destroy(), 20);
      }, 3);
      try {
        // More than the 5 starts in 10 seconds that systemd allows.
        for (let change = 0; change < 7; change++) {
          await manager.install([socket(change), service]);
          // Until a client starts the service, or the socket ends.
          await waitFor(async () => assert.notDeepEqual([await stateOf('q.service'), await stateOf('q.socket')], ['inactive static', 'active enabled']));
          assert.equal(await stateOf('q.socket'), 'active enabled', 'change ' + change);
          assert.equal(await stateOf('q.service'), 'active static', 'change ' + change);
        }
      } finally {
        clearInterval(clients);
      }
      for (const { name } of outside) assert.equal(await stateOf(name), 'active static', name);
      assert.equal(await stateOf('idle.service'), 'inactive static');
    `,
  },
  {
    behavior:
      'a call that cannot learn the unit that it runs in rejects before anything changes, and one that is in no unit of the manager, or below systemd 254, goes on',
    module: `
      const bin = scratch + '/bin';
      await mkdir(bin);
      /** A manager whose systemctl fails like this at \`whoami\`, and is the real one for each other verb. */
      const answering = async (exitCode, words) => {
        await writeFile(bin + '/words', words + '\\n');
        await writeFile(bin + '/systemctl', '#!/bin/sh\\ncase " $* " in *" whoami "*) cat ' + bin + '/words >&2; exit ' + exitCode + ';; esac\\nexec /usr/bin/systemctl "$@"\\n', { mode: 0o755 });
        const asked = { ...options, env: { ...process.env, PATH: bin + ':' + process.env.PATH } };
        return isRoot ? new SystemManager(asked) : new UserManager(asked);
      };
      const old = sleeper('old.service');
      await manager.install([old]);
      const all = async () => {
        const entries = await readdir(folder, { recursive: true, withFileTypes: true });
        return Promise.all(entries.map(async (entry) => {
          const path = entry.parentPath + '/' + entry.name;
          return [path, entry.isFile() ? await readFile(path, 'utf8') : entry.isSymbolicLink() ? await readlink(path) : ''];
        }));
      };
      const before = { files: await all(), facts: await factsOf('old.service') };

      // What systemctl 263 prints with 6 file descriptors, for a process that ended, and with 3 file descriptors.
      for (const [exitCode, words] of [
        [1, 'Failed to get unit that PID 7 belongs to: Too many open files'],
        [1, "PID 7 doesn't exist or is already gone."],
        [127, 'systemctl: error while loading shared libraries: libm.so.6: cannot open shared object file: Error 24'],
      ]) {
        const failing = await answering(exitCode, words);
        const isThatFailure = (error) =>
          error instanceof ProgramFailedError && error.args.includes('whoami') && error.exitCode === exitCode && error.stderr === words + '\\n';
        await assert.rejects(failing.install([sleeper('old.service', WANTED, 700), sleeper('new.service')]), isThatFailure);
        await assert.rejects(failing.uninstall(['old.service']), isThatFailure);
        assert.deepEqual({ files: await all(), facts: await factsOf('old.service') }, before);
        assert.equal(await isThere(kept + '/unfinished'), false);
      }

      const goesOn = async (asked, seconds) => {
        await asked.install([sleeper('new.service', WANTED, seconds)]);
        assert.equal(await program('new.service'), String(seconds));
        await asked.uninstall(['new.service']);
        assert.equal(await isThere(folder + '/new.service'), false);
      };
      // The words of systemctl 254 and 255, of 246 to 253, and of the older ones.
      for (const words of ['Failed to get unit for ourselves: PID 7 does not belong to any loaded unit.', 'Unknown command verb whoami.', 'Unknown operation whoami.'])
        await goesOn(await answering(1, words), 700);
      // The system manager has a unit for each process but one in a cgroup that systemd did not make.
      if (isRoot) {
        await mkdir('/sys/fs/cgroup/of-nobody');
        await writeFile('/sys/fs/cgroup/of-nobody/cgroup.procs', String(process.pid));
      }
      await assert.rejects(manager.unitByPid(process.pid), { stderr: 'PID ' + process.pid + ' does not belong to any loaded unit.\\n' });
      await goesOn(manager, 800);
    `,
  },
  {
    behavior:
      'a call from inside a unit rejects when it would stop or restart that unit, and resolves when it would not, or from a transient unit',
    module: `
      ${callerScript(`
        import { mkdir, writeFile } from 'node:fs/promises';
        const isInside = process.argv.length > 3;
        if (!isInside) setInterval(() => {}, 1e6);
        if (!task.isTransient || isInside)
          await writeFile(scratch + '/' + (process.argv[3] ?? process.env.INVOCATION_ID), await call());
        // The install starts this program again, which then makes no call.
        else if ((await mkdir(scratch + '/handed-over', { recursive: true })) !== undefined)
          await new systemd.SystemdRun([isRoot ? '--system' : '--user'], options).service({
            name: 'installer.service',
            Service: { Type: 'exec', ExecStart: [process.execPath, process.argv[1], scratch, process.env.INVOCATION_ID] },
          });
      `)}
      const caller = (name, unit, comment) =>
        file(name, '[Unit]\\n' + unit + '[Service]\\nExecStart=' + CALL + '\\n# ' + comment + '\\n' + WANTED);
      /** What the program of the unit says about the call that it makes when it starts. */
      const said = async (unit, work, isTransient, ...args) => {
        await writeFile(scratch + '/work', JSON.stringify({ work, args, isTransient }));
        await new Service(manager, unit).restart();
        return answerOf(unit);
      };
      const answerOf = async (unit) => {
        const path = scratch + '/' + (await factsOf(unit)).InvocationID;
        return waitFor(async () => {
          const answer = (await isThere(path)) ? await readFile(path, 'utf8') : '';
          assert.notEqual(answer, '', 'No answer of ' + unit);
          return answer;
        });
      };
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      // systemd puts a "_" before the group of the second name.
      for (const name of ['self.service', 'memory.service']) {
        const self = caller(name, '', 'old');
        const changed = caller(name, '', 'new');
        await manager.install([self]);
        // Its first start must not take the work of the next one.
        await answerOf(name);
        assert.equal(await said(name, 'install', false, [self, sleeper('new.service')]), 'resolved');
        assert.equal(await stateOf('new.service'), 'active enabled');
        assert.equal(await said(name, 'install', false, [changed, sleeper('other.service')]), 'CallerUnitError ' + name + ' before the write');
        assert.equal(await said(name, 'uninstall', false, ['new.service', name]), 'CallerUnitError ' + name + ' before the write');
        assert.deepEqual(await manager.installed(), ['new.service', name].toSorted());
        assert.equal(await isThere(kept + '/unfinished'), false);
        assert.equal(await stateOf(name), 'active enabled');
        assert.equal(await said(name, 'uninstall', false, ['new.service']), 'resolved');
        await manager.uninstall([name]);
      }

      const socket = (port) => file('app.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const base = [sleeper('base.service'), caller('app.service', 'Requires=base.service\\nAfter=base.service\\n', ''), socket(7120)];
      await manager.install(base);
      // Its first start must not take the work of the next one.
      await answerOf('app.service');
      assert.equal(await said('app.service', 'install', false, [sleeper('base.service', WANTED, 700)]), 'CallerUnitError app.service before the write');
      assert.equal(await said('app.service', 'install', false, [socket(7121)]), 'CallerUnitError app.service before the write');
      await manager.uninstall(base.map(({ name }) => name));

      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      await manager.install([caller('way.service', '', 'old')]);
      // Its first start must not take the work of the next one.
      await answerOf('way.service');
      const changed = caller('way.service', '', 'new');
      const { InvocationID } = await factsOf('way.service');
      assert.equal(await said('way.service', 'install', true, [changed]), 'resolved');
      assert.match(await readFile(folder + '/way.service', 'utf8'), /# new/);
      assert.equal(await stateOf('way.service'), 'active enabled');
      assert.notEqual((await factsOf('way.service')).InvocationID, InvocationID);

      // systemd learns from the new file only that it names the unit of the caller.
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      await manager.install([caller('app.service', 'Conflicts=peer.service\\n', '')]);
      // Its first start must not take the work of the next one.
      await answerOf('app.service');
      const rival = file('rival.service', '[Unit]\\nConflicts=app.service\\n' + sleeper('rival.service').text);
      for (const unit of [socket(7122), rival, sleeper('peer.service')]) {
        assert.equal(await said('app.service', 'install', false, [unit]), 'CallerUnitError app.service after the reload');
        assert.equal(await stateOf('app.service'), 'active enabled');
        assert.equal(await stateOf(unit.name), 'inactive disabled');
        assert.equal(await readFile(kept + '/unfinished', 'utf8'), unit.name);

        await manager.install([unit]);

        assert.equal(await stateOf(unit.name), 'active enabled');
        assert.equal(await isThere(kept + '/unfinished'), false);
        await manager.uninstall([unit.name]);
      }

      // The start of the unit of the caller is over, so nothing waits for it.
      const next = file('next.service', '[Unit]\\nAfter=app.service\\n' + sleeper('next.service').text);
      assert.equal(await said('app.service', 'install', false, [next]), 'resolved');
      assert.equal(await stateOf('next.service'), 'active enabled');

      // The unit of the caller is starting, and the call also stops another unit.
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      await manager.install([door(7123), sleeper('door.service', '')]);
      for (const [index, type] of ['oneshot', 'notify'].entries()) {
        const name = type + '.service';
        const starting = (comment) => {
          const { text } = caller(name, '', comment);
          return file(name, text.replace('[Service]\\n', '[Service]\\nType=' + type + '\\n'));
        };
        await writeFile(folder + '/' + name, starting('old').text);
        await manager.reload();
        await links.enable([name]);
        await new Service(manager, 'door.service').start();
        for (const { files, answer } of [
          { files: [starting('old'), door(7124 + index)], answer: 'resolved' },
          { files: [starting('new')], answer: 'CallerUnitError ' + name + ' before the write' },
        ]) {
          await writeFile(scratch + '/work', JSON.stringify({ work: 'install', args: [files] }));
          await new Service(manager, name).start({ noBlock: true });
          await waitFor(async () => assert.equal(await stateOf(name), 'activating enabled'));
          assert.equal(await answerOf(name), answer);
          assert.equal(await stateOf(name), 'activating enabled');
          assert.equal(await readFile(folder + '/' + name, 'utf8'), starting('old').text);
          await new Service(manager, name).stop();
        }
        assert.equal(await stateOf('door.service'), 'inactive static');
      }
    `,
  },
  {
    behavior:
      'install() from a unit that is starting rejects when a job of the call waits for that unit, itself, over a unit that it pulls in or over a job that is there, and systemd does the job when the unit has started',
    module: `
      ${CALLER}
      await put('starts.service', '[Unit]\\nStartLimitIntervalSec=0\\n[Service]\\nType=oneshot\\nExecStart=' + CALL + '\\n');
      const REJECTS = 'CallerUnitError starts.service in the queue';

      const late = withUnit('late.service', 'After=starts.service');
      assert.equal(await said('start', 'starts.service', 'install', [late]), REJECTS);
      await until('late.service', 'active disabled');
      assert.equal(await readFile(kept + '/unfinished', 'utf8'), 'late.service');
      await manager.install([late]);
      assert.equal(await stateOf('late.service'), 'active enabled');
      assert.equal(await isThere(kept + '/unfinished'), false);

      // systemd 259 queues each name of a call by itself, and none gets lost.
      const crowd = Array.from({ length: 20 }, (_, index) => withUnit('crowd-' + index + '.service', 'After=starts.service'));
      assert.equal(await said('start', 'starts.service', 'install', crowd), REJECTS);
      const names = crowd.map(({ name }) => name);
      assert.deepEqual((await readFile(kept + '/unfinished', 'utf8')).split('\\n').toSorted(), names.toSorted());
      for (const name of names) await until(name, 'active disabled');
      await manager.install(crowd);
      for (const name of names) assert.equal(await stateOf(name), 'active enabled');

      // middle.service has no job before the call.
      await put('middle.service', withUnit('middle.service', 'After=starts.service', '').text);
      const pulls = withUnit('pulls.service', 'Wants=middle.service\\nAfter=middle.service');
      assert.equal(await said('start', 'starts.service', 'install', [pulls]), REJECTS);
      await until('pulls.service', 'active disabled');

      // The job of the target waits for the unit of the caller.
      await put('stage.target', '[Unit]\\nWants=starts.service\\n');
      assert.equal(await said('start', 'stage.target', 'install', [withUnit('second.service', 'After=stage.target')]), REJECTS);
      await until('second.service', 'active disabled');
      // Now the target has no job, so the same order is no wait.
      assert.equal(await said('start', 'starts.service', 'install', [withUnit('third.service', 'After=stage.target')]), 'resolved');
      assert.equal(await stateOf('third.service'), 'active enabled');

      // systemd has one job for a unit, so a cancel would take that of the boot.
      const boot = (seconds) => withUnit('boot.service', 'After=starts.service', WANTED, seconds);
      await manager.install([boot(600)]);
      await new Service(manager, 'boot.service').stop();
      await put('boot.target', '[Unit]\\nWants=starts.service boot.service\\n');
      assert.equal(await said('start', 'boot.target', 'install', [boot(700)]), REJECTS);
      await until('boot.service', 'active disabled');
      assert.equal(await program('boot.service'), '700');
    `,
  },
  {
    behavior:
      'install() from a unit that is starting stops nothing when an active unit of the call waits for that one, and resolves for units that do not wait for it',
    module: `
      ${CALLER}
      await put('starts.service', '[Unit]\\nStartLimitIntervalSec=0\\n[Service]\\nType=oneshot\\nExecStart=' + CALL + '\\n');
      const late = withUnit('late.service', 'After=starts.service');
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      await manager.install([late, door(7150), sleeper('door.service', '')]);

      // Nothing stops, so the unit that waits gets no start.
      assert.equal(await said('start', 'starts.service', 'install', [late, door(7150)]), 'resolved');

      // After a stop, each unit of the call that ran gets a start.
      await new Service(manager, 'door.service').start();
      const { MainPID } = await factsOf('door.service');
      assert.equal(await said('start', 'starts.service', 'install', [late, door(7151)]), 'CallerUnitError starts.service in the queue');
      assert.equal((await factsOf('door.service')).MainPID, MainPID);
      await manager.install([late, door(7151)]);
      assert.equal(await stateOf('door.service'), 'inactive static');
      assert.equal(await isThere(kept + '/unfinished'), false);

      // The start of slow.service takes longer than the first look at the queue.
      await new Service(manager, 'door.service').start();
      const slow = file('slow.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sleep 1\\n' + WANTED);
      assert.equal(await said('start', 'starts.service', 'install', [slow, sleeper('free.service'), door(7152)]), 'resolved');
      assert.equal(await stateOf('slow.service'), 'inactive enabled');
      assert.equal(await stateOf('free.service'), 'active enabled');
      assert.equal(await stateOf('door.service'), 'inactive static');
    `,
  },
  {
    behavior:
      'install() from a unit that is starting and that stops nothing rejects when an active unit waits for that one, and systemd restarts it from its new file when the unit has started',
    module: `
      ${CALLER}
      await put('starts.service', '[Unit]\\nStartLimitIntervalSec=0\\n[Service]\\nType=oneshot\\nExecStart=' + CALL + '\\n');
      const late = (seconds) => withUnit('late.service', 'After=starts.service', WANTED, seconds);
      await manager.install([late(600)]);
      const { MainPID } = await factsOf('late.service');

      assert.equal(await said('start', 'starts.service', 'install', [late(700)]), 'CallerUnitError starts.service in the queue');

      await waitFor(async () => assert.notEqual((await factsOf('late.service')).MainPID, MainPID, 'late.service still has the process of its old file'));
      await until('late.service', 'active disabled');
      assert.equal(await program('late.service'), '700');
    `,
  },
  {
    behavior:
      'a call from the ExecStop= of a unit rejects when a unit of the call waits for that stop, and systemd does the job after it',
    module: `
      ${CALLER}
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      const leaves = withUnit('leaves.service', 'After=dep.service');
      leaves.text = leaves.text.replace(WANTED, 'ExecStop=' + CALL + '\\n' + WANTED);
      const REJECTS = 'CallerUnitError leaves.service in the queue';
      await manager.install([sleeper('dep.service'), sleeper('free.service'), leaves]);

      const changed = sleeper('dep.service', WANTED, 700);
      assert.equal(await said('stop', 'leaves.service', 'install', [changed]), REJECTS);
      await until('dep.service', 'active disabled');
      assert.equal(await program('dep.service'), '700');
      assert.equal(await stateOf('leaves.service'), 'inactive enabled');
      await manager.install([changed]);

      await new Service(manager, 'leaves.service').start();
      assert.equal(await said('stop', 'leaves.service', 'uninstall', ['dep.service']), REJECTS);
      await until('dep.service', 'inactive disabled');
      assert.equal(await stateOf('leaves.service'), 'inactive enabled');
      assert.equal(await isThere(folder + '/dep.service'), true);
      await manager.uninstall(['dep.service']);

      // With no order between the two, the stop of the other one does not wait.
      await new Service(manager, 'leaves.service').start();
      assert.equal(await said('stop', 'leaves.service', 'uninstall', ['free.service']), 'resolved');
      assert.deepEqual(await manager.installed(), ['leaves.service']);
    `,
  },
  {
    behavior:
      'install() from inside a unit rejects when a unit of the call waits for the reload of that unit, although the reload would end, and resolves when that unit reloads while the one of the call already starts',
    module: `
      ${CALLER}
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      const isThereSoon = (name) => '/bin/sh -c "until test -e ' + scratch + '/' + name + '; do sleep 0.1; done"\\n';
      const slow = (comment) => file('slow.service', '[Unit]\\nAfter=app.service\\n[Service]\\nType=oneshot\\nExecStart=' + isThereSoon('started') + '# ' + comment + '\\n' + WANTED);
      await manager.install([file('app.service', '[Service]\\nExecStart=' + CALL + ' stays\\nExecReload=' + isThereSoon('reloaded') + WANTED)]);
      // Its first start must not take the work of the next one.
      await answerOf('the first start of app.service');
      /** The program of app.service installs these, and app.service begins to reload while slow.service starts. */
      const installs = async (...files) => {
        for (const name of ['answer', 'started', 'reloaded']) await rm(scratch + '/' + name, { force: true });
        await writeFile(scratch + '/work', JSON.stringify({ work: 'install', args: [files] }));
        await new Service(manager, 'app.service').restart();
        await until('slow.service', 'activating disabled');
        await manager.systemctl(['reload', '--no-block', '--', 'app.service']);
        await until('app.service', 'reloading enabled');
      };

      await installs(slow('old'));
      // Longer than the wait between two looks at the queue.
      await delay(1000);
      await writeFile(scratch + '/started', '');
      assert.equal(await answerOf('install() of slow.service'), 'resolved');
      assert.equal(await stateOf('app.service'), 'reloading enabled');
      assert.equal(await stateOf('slow.service'), 'inactive enabled');
      await writeFile(scratch + '/reloaded', '');
      await until('app.service', 'active enabled');

      await installs(slow('new'), withUnit('late.service', 'After=slow.service app.service'));
      assert.equal(await answerOf('install() of late.service'), 'CallerUnitError app.service in the queue');
      await writeFile(scratch + '/started', '');
      await writeFile(scratch + '/reloaded', '');
      await until('late.service', 'active disabled');
      assert.equal(await stateOf('app.service'), 'active enabled');
    `,
  },
  {
    behavior:
      'install() waits until its signal when the unit of the caller waits for a transient unit or a scope that makes the call, and when a unit that it starts waits for the lock',
    module: `
      ${callerScript(`
        import { existsSync } from 'node:fs';
        import { writeFile } from 'node:fs/promises';
        import { setTimeout as delay } from 'node:timers/promises';
        const ending = new AbortController();
        const answer = manager[task.work](...task.args, { signal: ending.signal }).then(() => 'resolved', (error) => error.name + ' ' + error.found);
        void answer.then(async (text) => {
          await writeFile(scratch + '/answer', text);
          process.exit();
        });
        while (!existsSync(scratch + '/end')) await delay(50);
        ending.abort();
      `)}
      const until = (name, state) => waitFor(async () => assert.deepEqual([name, await stateOf(name)], [name, state]));
      const isAnswered = () => isThere(scratch + '/answer');
      const answer = () => waitFor(async () => {
        const text = (await isAnswered()) ? await readFile(scratch + '/answer', 'utf8') : '';
        assert.notEqual(text, '', 'No answer');
        return text;
      });
      const starts = (program) => file('starts.service', '[Service]\\nType=oneshot\\nExecStart=' + program + '\\n' + WANTED);
      // Longer than the wait between two looks at the queue.
      const LOOKS = 1500;

      const late = file('late.service', '[Unit]\\nAfter=starts.service\\n' + sleeper('late.service').text);
      await mkdir(folder, { recursive: true });
      for (const how of ['--wait --service-type=exec', '--scope']) {
        await writeFile(scratch + '/work', JSON.stringify({ work: 'install', args: [[late]] }));
        await writeFile(folder + '/starts.service', starts('/usr/bin/systemd-run ' + (isRoot ? '--system' : '--user') + ' --quiet --collect ' + how + ' ' + CALL).text);
        await manager.reload();
        await new Service(manager, 'starts.service').start({ noBlock: true });
        await waitFor(async () => assert.notEqual((await new Service(manager, 'late.service').show(['Job'])).Job, '', 'late.service has no job'));
        await delay(LOOKS);
        assert.equal(await isAnswered(), false, how);
        assert.equal(await stateOf('starts.service'), 'activating disabled', how);
        await writeFile(scratch + '/end', '');
        assert.equal(await answer(), 'AbortError undefined', how);
        await until('late.service', 'active disabled');

        await manager.install([late]);

        assert.equal(await stateOf('late.service'), 'active enabled', how);
        await manager.uninstall(['late.service', 'starts.service']);
        for (const name of ['answer', 'end']) await rm(scratch + '/' + name);
      }

      await writeFile(scratch + '/work', JSON.stringify({ work: 'install', args: [[sleeper('free.service')]] }));
      const ending = new AbortController();
      const first = assert.rejects(manager.install([starts(CALL)], { signal: ending.signal }), (error) => error === ending.signal.reason);
      await until('starts.service', 'activating disabled');
      await delay(LOOKS);
      assert.equal(await isAnswered(), false, 'the lock');
      assert.equal(await stateOf('starts.service'), 'activating disabled');
      ending.abort();
      await first;
      assert.equal(await answer(), 'resolved');
      assert.equal(await stateOf('free.service'), 'active enabled');
    `,
  },
  {
    behavior:
      'install() from inside a unit resolves when what it would stop is down, and rejects when a unit that its start pulls in conflicts with that unit',
    module: `
      ${CALLER}
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      const socket = (name, port, install) => file(name, '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + install);
      // Each restart of app.service starts these too, more often than the limit allows.
      const ends = (name, install) => file(name, '[Unit]\\nStartLimitIntervalSec=0\\n[Service]\\nType=oneshot\\nExecStart=/bin/true\\n' + install);
      const app =file('app.service', '[Unit]\\nStartLimitIntervalSec=0\\nRequires=once.service x.service\\nAfter=once.service x.service\\n[Service]\\nExecStart=' + CALL + ' stays\\n' + WANTED);
      await manager.install([socket('app.socket', 7160, WANTED), socket('x.socket', 7161, WANTED), ends('x.service', ''), ends('once.service', WANTED), app]);
      // Its first start must not take the work of the next one.
      await answerOf('the first start of app.service');

      for (const files of [
        // The service of a socket stops only when the socket starts again.
        [socket('app.socket', 7160, '')],
        [ends('once.service', '')],
        [socket('x.socket', 7162, WANTED), ends('x.service', '')],
      ]) {
        assert.equal(await said('restart', 'app.service', 'install', files), 'resolved', files[0].name);
        assert.equal(await stateOf('app.service'), 'active enabled');
      }

      await put('deep.service', withUnit('deep.service', 'Conflicts=app.service', '').text);
      await put('middle.service', withUnit('middle.service', 'Requires=deep.service', '').text);
      for (const relation of ['Requires', 'BindsTo', 'Wants', 'Upholds']) {
        const pulls = withUnit('pulls.service', relation + '=middle.service');
        assert.equal(await said('restart', 'app.service', 'install', [pulls]), 'CallerUnitError app.service after the reload', relation);
        assert.equal(await stateOf('app.service'), 'active enabled');
        assert.equal(await stateOf('pulls.service'), 'inactive disabled');
        await manager.uninstall(['pulls.service']);
      }
      await put('apart.service', withUnit('apart.service', 'Conflicts=other.service', '').text);
      assert.equal(await said('restart', 'app.service', 'install', [withUnit('honest.service', 'Requires=apart.service')]), 'resolved');
    `,
  },
  {
    behavior:
      'install() runs a changed oneshot service once when a changed unit of the call requires it, and not one time for each',
    module: `
      const slow = (comment) => {
        const once = counter('once.service', comment);
        return file(once.name, once.text.replace('echo ran', 'sleep 0.5; echo ran'));
      };
      const needs = (seconds) => file('needs.service', '[Unit]\\nRequires=once.service\\nAfter=once.service\\n' + sleeper('needs.service', WANTED, seconds).text);
      await manager.install([slow(''), needs(600)]);
      assert.equal(await runs('once.service'), 1);

      await manager.install([slow('# new\\n'), needs(700)]);

      assert.equal(await runs('once.service'), 2);
      assert.equal(await program('needs.service'), '700');
    `,
  },
  {
    behavior:
      'install() that stops nothing which runs does not start a unit outside the call, so an ended oneshot service that this one requires does not run again',
    module: `
      const once = counter('once.service');
      await manager.install([once]);
      await mkdir(folder, { recursive: true });
      await writeFile(folder + '/web.service', '[Unit]\\nRequires=once.service\\nAfter=once.service\\n' + sleeper('web.service', '').text);
      await manager.reload();
      await new Service(manager, 'web.service').start();
      const before = await runs('once.service');

      await manager.install([file(once.name, once.text.replace(WANTED, ''))]);

      assert.equal(await runs('once.service'), before);
      assert.equal(await stateOf('web.service'), 'active static');
    `,
  },
  {
    behavior:
      'install() from a unit that is starting does not run an ended oneshot service one time more for an active unit that requires it, and goes through when that service is at its start limit',
    module: `
      ${CALLER}
      await put('starts.service', '[Unit]\\nStartLimitIntervalSec=0\\n[Service]\\nType=oneshot\\nExecStart=' + CALL + '\\n');
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const web = (seconds) => withUnit('web.service', 'Requires=once.service\\nAfter=once.service', WANTED, seconds);
      await manager.install([counter('once.service'), web(600), door(7180), sleeper('door.service', '')]);

      // Only a call that stops something tries its active units first.
      await new Service(manager, 'door.service').start();
      const before = await runs('once.service');
      assert.equal(await said('start', 'starts.service', 'install', [web(700), door(7181)]), 'resolved');
      assert.equal(await runs('once.service'), before + 1);
      assert.equal(await program('web.service'), '700');

      // An install can start it twice on systemd 259.
      const once = (comment) => file('once.service', '[Unit]\\nStartLimitIntervalSec=600\\nStartLimitBurst=3\\n' + counter('once.service', comment).text);
      await manager.install([once('')]);
      const limited = new Service(manager, 'once.service');
      for (let start = 0; start < 3; start++) await limited.start().catch(() => {});
      await assert.rejects(limited.start(), ProgramFailedError);
      assert.equal(await stateOf('web.service'), 'active enabled');
      await new Service(manager, 'door.service').start();
      assert.equal(await said('start', 'starts.service', 'install', [once('# new\\n'), web(800), door(7182)]), 'resolved');
      assert.equal(await program('web.service'), '800');
    `,
  },
  {
    behavior:
      'install() from inside a unit rejects when a unit outside the call that a restart restarts pulls in one that conflicts with that unit, and resolves when that one is behind an active unit',
    module: `
      ${CALLER}
      const FREE = 'StartLimitIntervalSec=0\\n';
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      const app = file('app.service', '[Unit]\\n' + FREE + '[Service]\\nExecStart=' + CALL + ' stays\\n' + WANTED);
      const changes = (seconds) => withUnit('changes.service', FREE, WANTED, seconds);
      await manager.install([app]);
      // Its first start must not take the work of the next one.
      await answerOf('the first start of app.service');
      await put('deep.service', withUnit('deep.service', FREE + 'Conflicts=app.service', '').text);
      await put('kick.service', withUnit('kick.service', FREE + 'Wants=outside.service', '').text);

      for (const relation of ['Requires=', 'BindsTo=', 'PartOf=', 'Requisite=', 'RefuseManualStart=yes\\nRequires=']) {
        await manager.install([changes(600)]);
        await put('outside.service', withUnit('outside.service', FREE + 'Wants=deep.service\\nAfter=changes.service\\n' + relation + 'changes.service', '').text);
        await new Service(manager, 'kick.service').start();
        await until('outside.service', 'active static');
        // Its start stops deep.service.
        assert.equal(await said('restart', 'app.service', 'install', [changes(700)]), 'CallerUnitError app.service after the reload', relation);
        assert.equal(await stateOf('app.service'), 'active enabled');
        assert.equal(await stateOf('deep.service'), 'inactive static');
        assert.equal(await program('changes.service'), '600');
        await new Service(manager, 'kick.service').stop();
        await new Service(manager, 'outside.service').stop();
        await manager.uninstall(['changes.service']);
      }

      // systemd starts nothing for a unit that is active already.
      await put('middle.service', withUnit('middle.service', 'Wants=deep.service', '').text);
      await new Service(manager, 'middle.service').start();
      assert.equal(await said('restart', 'app.service', 'install', [withUnit('honest.service', 'Wants=middle.service')]), 'resolved');
      assert.equal(await stateOf('app.service'), 'active enabled');
      assert.equal(await stateOf('deep.service'), 'inactive static');
    `,
  },
  {
    behavior:
      'uninstall() from inside a unit resolves for a unit that is down and that this one requires, and rejects for one that runs and refuses a stop',
    module: `
      ${CALLER}
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      const once = counter('once.service');
      const refuses = withUnit('refuses.service', 'RefuseManualStop=yes');
      const app = file('app.service', '[Unit]\\nRequires=once.service refuses.service\\nAfter=once.service refuses.service\\n[Service]\\nExecStart=' + CALL + ' stays\\n' + WANTED);
      await manager.install([once, refuses, app]);
      // Its first start must not take the work of the next one.
      await answerOf('the first start of app.service');

      // It stops when its file is gone.
      assert.equal(await said('restart', 'app.service', 'uninstall', ['refuses.service']), 'CallerUnitError app.service before the write');
      assert.equal(await stateOf('refuses.service'), 'active enabled');
      assert.equal(await stateOf('once.service'), 'inactive enabled');
      assert.equal(await said('restart', 'app.service', 'uninstall', ['once.service']), 'resolved');

      assert.equal(await stateOf('app.service'), 'active enabled');
      assert.deepEqual((await manager.installed()).toSorted(), ['app.service', 'refuses.service']);
    `,
  },
  {
    behavior:
      'uninstall() from inside a unit rejects for a unit that this one has BindsTo= or PartOf= for, and for one with PropagatesStopTo= this one',
    module: `
      ${CALLER}
      for (const { ofCaller, ofOther } of [
        { ofCaller: 'BindsTo=x.service\\nAfter=x.service', ofOther: '' },
        { ofCaller: 'PartOf=x.service', ofOther: '' },
        { ofCaller: '', ofOther: 'PropagatesStopTo=app.service' },
      ]) {
        const relation = ofCaller + ofOther;
        await rm(scratch + '/answer', { force: true });
        await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
        await manager.install([withUnit('x.service', ofOther)]);
        await manager.install([file('app.service', '[Unit]\\n' + ofCaller + '\\n[Service]\\nExecStart=' + CALL + ' stays\\n' + WANTED)]);
        // Its first start must not take the work of the next one.
        await answerOf('the first start of app.service');

        assert.equal(await said('restart', 'app.service', 'uninstall', ['x.service']), 'CallerUnitError app.service before the write', relation);

        assert.equal(await stateOf('x.service'), 'active enabled', relation);
        assert.equal(await stateOf('app.service'), 'active enabled', relation);
        await manager.uninstall(['app.service', 'x.service']);
      }
    `,
  },
  {
    behavior:
      'install() of the changed file of the unit that it runs in resolves while the file that is there refuses a stop or a start, and rejects after the reload when the new one does not',
    module: `
      ${CALLER}
      const own = (name, unit, comment) => file(name, '[Unit]\\n' + unit + '\\n[Service]\\nExecStart=' + CALL + ' stays\\n# ' + comment + '\\n' + WANTED);
      for (const refusal of ['RefuseManualStop=yes', 'RefuseManualStart=yes'])
        for (const { word, unit, answer } of [
          { word: 'keeps', unit: refusal, answer: () => 'resolved' },
          { word: 'loses', unit: '', answer: (name) => 'CallerUnitError ' + name + ' after the reload' },
        ]) {
          const name = word + '-' + refusal.replace('=', '-') + '.service';
          const kick = 'kick-' + name;
          await put(name, own(name, refusal, 'old').text);
          await put(kick, withUnit(kick, 'Wants=' + name, '').text);

          assert.equal(await said('start', kick, 'install', [own(name, unit, 'new')]), answer(name), name);

          assert.equal((await factsOf(name)).ActiveState, 'active', name);
          assert.match(await readFile(folder + '/' + name, 'utf8'), /# new/);
        }
    `,
  },
  {
    behavior:
      'install() that fails after a stop leaves a unit outside the call to the same call again, and no call for another unit, no uninstall and no old line of the list starts it',
    module: `
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const ends = (program) => file('ends.service', '[Service]\\nType=oneshot\\nExecStart=/bin/' + program + '\\n' + WANTED);
      const outside = new Service(manager, 'outside.service');
      const starts = async () => ((await isThere(kept + '/start-list')) ? readFile(kept + '/start-list', 'utf8') : '');
      const put = async () => {
        await mkdir(folder, { recursive: true });
        await writeFile(folder + '/outside.service', '[Unit]\\nRequires=door.service\\nAfter=door.service\\n' + sleeper('outside.service', '').text);
        await manager.reload();
      };
      /** Leaves outside.service down, and gives the call that finishes the work. */
      const failed = async (port) => {
        await manager.install([door(port), sleeper('door.service', '')]);
        await put();
        await outside.start();
        const next = [door(port + 1), sleeper('door.service', '')];
        await assert.rejects(manager.install([...next, ends('false')]), ProgramFailedError);
        assert.equal(await stateOf('outside.service'), 'inactive static');
        assert.equal(await starts(), 'door.socket outside.service');
        return [...next, ends('true')];
      };

      const next = await failed(7190);
      await manager.install([sleeper('other.service')]);
      assert.equal(await stateOf('outside.service'), 'inactive static');
      await manager.install(next);
      assert.equal(await stateOf('outside.service'), 'active static');
      assert.deepEqual(await readdir(kept), ['lock']);
      await outside.stop();
      await manager.install(next);
      assert.equal(await stateOf('outside.service'), 'inactive static');

      await failed(7192);
      await manager.uninstall(['door.socket']);
      assert.equal(await starts(), '');
      assert.equal(await stateOf('outside.service'), 'inactive static');

      const without = await failed(7194);
      await manager.uninstall(['outside.service']);
      assert.equal(await starts(), '');
      await manager.install(without);

      // A unit that is gone would let each later install fail.
      const gone = await failed(7196);
      await rm(folder + '/outside.service');
      await manager.reload();
      await manager.install(gone);
      assert.deepEqual(await readdir(kept), ['lock']);

      // A kill between two writes can leave a line whose socket is finished.
      await put();
      await writeFile(kept + '/start-list', 'door.socket outside.service');
      await manager.install([door(7198)]);
      assert.equal(await stateOf('outside.service'), 'inactive static');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'install() of a changed socket resolves when its stop took down a unit that refuses a start by hand, and leaves that one down',
    module: `
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const service = sleeper('door.service', '');
      const refuses = file('refuses.service', '[Unit]\\nRefuseManualStart=yes\\nRequires=door.service\\nAfter=door.service\\n' + sleeper('refuses.service', '').text);
      const pulls = file('pulls.service', '[Unit]\\nWants=refuses.service\\n' + sleeper('pulls.service', '').text);
      await manager.install([door(7420), service, refuses, pulls]);
      await new Service(manager, 'pulls.service').start();
      assert.equal(await stateOf('refuses.service'), 'active static');

      await manager.install([door(7421), service]);

      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.equal(await stateOf('refuses.service'), 'inactive static');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'an install that stops a service resolves when a transient unit required it, and starts the unit file that required it too, and a oneshot service of the call once',
    module: `
      ${TRANSIENT}
      const once = await failedOnce(door(7310), sleeper('door.service', ''));
      await rm(scratch + '/broken');
      await putOutside('own.service');
      runTransient('/bin/sleep', '600');
      const before = await runs('once.service');

      await assert.doesNotReject(manager.install([door(7311), once]), 'the install');

      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.equal(await stateOf('own.service'), 'active static');
      assert.equal((await factsOf('gone.service')).LoadState, 'not-found');
      assert.equal(await runs('once.service'), before + 1);
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'install() starts a transient unit again that failed when the install stopped it, also after a call that ended there',
    module: `
      ${TRANSIENT}
      await manager.install([door(7312), sleeper('door.service', '')]);
      await runFailing();
      const { InvocationID } = await factsOf('gone.service');
      await rm(scratch + '/trapped');

      await assert.doesNotReject(manager.install([door(7313)]), 'the install');

      const after = await factsOf('gone.service');
      assert.equal(after.ActiveState, 'active');
      assert.notEqual(after.InvocationID, InvocationID);
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);

      await waitFor(async () => assert.ok(await isThere(scratch + '/trapped')));
      const { systemctl } = manager;
      manager.systemctl = async (args, options) => {
        const stdout = await systemctl.call(manager, args, options);
        if (args[0] === 'stop') throw new Error('ended after the stop');
        return stdout;
      };
      await assert.rejects(manager.install([door(7314)]), /ended after the stop/);
      manager.systemctl = systemctl;
      assert.equal((await factsOf('gone.service')).ActiveState, 'failed');
      await assert.doesNotReject(manager.install([door(7314)]), 'the install after one that ended');
      assert.equal((await factsOf('gone.service')).ActiveState, 'active');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'install() leaves a unit file down that needs a transient unit which is gone, also over another unit, and starts the others',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      await manager.install([door(7320), withUnit('door.service', free, '')]);
      await putOutside('own.service', free);
      for (const [index, relation] of ['Requires=', 'BindsTo=', 'Requisite='].entries()) {
        runTransient('/bin/sleep', '600');
        await putOutside('needs.service', free + 'After=gone.service\\n' + relation + 'gone.service');
        await putOutside('behind.service', free + 'After=needs.service\\nRequires=needs.service');

        await assert.doesNotReject(manager.install([door(7321 + index)]), relation);

        assert.equal(await stateOf('door.socket'), 'active enabled', relation);
        assert.equal(await stateOf('own.service'), 'active static', relation);
        for (const name of ['needs.service', 'behind.service']) assert.equal(await stateOf(name), 'inactive static', relation + name);
        assert.deepEqual(await readdir(kept), ['lock'], relation);
      }
    `,
  },
  {
    behavior:
      'install() starts a unit outside the call again while its Requisite= unit runs, although what that one requires is gone, and leaves it down when that one cannot start',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      await manager.install([door(7350), withUnit('door.service', free, '')]);
      await put('lost.service', sleeper('lost.service', '').text);
      await put('runs.service', withUnit('runs.service', 'Requires=lost.service', '').text);
      await new Service(manager, 'runs.service').start();
      await rm(folder + '/lost.service');
      await putOutside('needs.service', free + 'After=runs.service\\nRequisite=runs.service');
      const { InvocationID } = await factsOf('needs.service');
      assert.equal((await factsOf('lost.service')).LoadState, 'not-found');

      await assert.doesNotReject(manager.install([door(7351)]), 'the install');

      assert.equal(await stateOf('needs.service'), 'active static');
      assert.notEqual((await factsOf('needs.service')).InvocationID, InvocationID);
      assert.deepEqual(await readdir(kept), ['lock']);

      runTransient('/bin/sleep', '600');
      await putOutside('between.service', free + 'After=gone.service\\nRequires=gone.service');
      await putOutside('asks.service', free + 'After=between.service\\nRequisite=between.service');

      await assert.doesNotReject(manager.install([door(7352)]), 'the install that stops the Requisite= unit too');

      for (const name of ['between.service', 'asks.service']) assert.equal(await stateOf(name), 'inactive static', name);
      assert.equal(await stateOf('needs.service'), 'active static');
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);

      // systemd starts nothing that names a unit with no file, also while that one runs.
      await rm(folder + '/runs.service');
      await manager.reload();

      await assert.doesNotReject(manager.install([door(7353)]), 'the install while the Requisite= unit runs without its file');

      assert.equal((await factsOf('runs.service')).ActiveState, 'active');
      assert.equal(await stateOf('needs.service'), 'inactive static');
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'install() starts a transient unit again whose program failed before it, while a command of that unit still runs',
    module: `
      ${TRANSIENT}
      await manager.install([door(7400), withUnit('door.service', 'StartLimitIntervalSec=0', '')]);
      // Ends with 0 at a stop too. Else the stop makes the unit fail, and systemd keeps it for that.
      await writeFile(scratch + '/hold.sh', 'trap "exit 0" TERM\\nwhile test ! -e ' + scratch + '/go; do sleep 0.1; done\\n');
      await writeFile(scratch + '/once.sh', 'test -e ' + scratch + '/ran && exec sleep 600\\ntouch ' + scratch + '/ran\\nexit 4\\n');
      const { systemctl } = manager;
      for (const [index, { command, state }] of [
        { command: 'ExecStopPost=', state: 'deactivating' },
        { command: 'ExecStartPost=', state: 'activating' },
      ].entries()) {
        for (const name of ['ran', 'go']) await rm(scratch + '/' + name, { force: true });
        runTransient('--no-block', '-p', command + '/bin/sh ' + scratch + '/hold.sh', '/bin/sh', scratch + '/once.sh');
        const gone = new Service(manager, 'gone.service');
        await waitFor(async () => assert.deepEqual({ ...(await gone.show(['ActiveState', 'Result'])) }, { ActiveState: state, Result: 'exit-code' }));
        const { InvocationID } = await factsOf('gone.service');
        manager.systemctl = async (args, options) => {
          if (args[0] === 'stop') await writeFile(scratch + '/go', '');
          return systemctl.call(manager, args, options);
        };

        await assert.doesNotReject(manager.install([door(7401 + index)]), command);

        manager.systemctl = systemctl;
        const after = await factsOf('gone.service');
        assert.deepEqual([after.LoadState, after.ActiveState], ['loaded', 'active'], command);
        assert.notEqual(after.InvocationID, InvocationID, command);
        assert.equal(await stateOf('door.socket'), 'active enabled', command);
        assert.deepEqual(await readdir(kept), ['lock'], command);
        await gone.stop();
      }
    `,
  },
  {
    behavior:
      'install() starts the units again that its stop took down and that name each other in Requisite=, in whatever order systemd gives them',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      const b = 'After=b.service\\nRequisite=b.service';
      const shapes = [
        { shape: 'a pair', units: { 'b.service': '', 'needs.service': b } },
        { shape: 'a pair with no order', units: { 'b.service': '', 'needs.service': 'Requisite=b.service' } },
        { shape: 'a chain', units: { 'c.service': '', 'b.service': 'After=c.service\\nRequisite=c.service', 'needs.service': b } },
        { shape: 'one that a third one starts', units: { 'b.service': 'RefuseManualStart=yes', 'c.service': 'Wants=b.service', 'needs.service': b } },
        { shape: 'one that a third one requires', units: { 'b.service': 'RefuseManualStart=yes', 'c.service': 'Requires=b.service', 'needs.service': b } },
      ];
      // systemd 259 starts such a pair in one of its two orders only, and nothing says in which.
      if (Number.parseInt((await manager.show(['Version'])).Version) >= 263)
        shapes.push({ shape: 'two that name each other', units: { 'b.service': 'Requisite=needs.service', 'needs.service': 'Requisite=b.service' } });
      await manager.install([door(7410), withUnit('door.service', free, '')]);
      const { systemctl } = manager;
      let port = 7410;
      for (const { shape, units } of shapes) {
        const names = Object.keys(units);
        for (const [name, unit] of Object.entries(units)) await put(name, withUnit(name, free + DOOR + unit, '').text);
        // systemd gives these names in an order of its own that varies, so each order is forced.
        for (const order of [names, names.toReversed()]) {
          await manager.systemctl(['start', '--', 'door.service', ...names.filter((name) => units[name] !== 'RefuseManualStart=yes')]);
          for (const name of names) assert.equal(await stateOf(name), 'active static', shape + ', before, ' + name);
          let forced = 0;
          manager.systemctl = async (args, options) => {
            const stdout = await systemctl.call(manager, args, options);
            if (args.at(-1) !== 'door.service' || !args.includes('--property=RequiredBy')) return stdout;
            forced++;
            assert.deepEqual(stdout.trim().replace('RequiredBy=', '').split(' ').toSorted(), names.toSorted());
            return 'RequiredBy=' + order.join(' ') + '\\n';
          };
          const label = shape + ': ' + order.join(' ');

          await assert.doesNotReject(manager.install([door(++port)]), label);

          manager.systemctl = systemctl;
          assert.ok(forced > 0, label);
          for (const name of names) assert.equal(await stateOf(name), 'active static', label + ', ' + name);
          assert.equal(await stateOf('door.socket'), 'active enabled', label);
          assert.deepEqual(await readdir(kept), ['lock'], label);
        }
        await manager.systemctl(['stop', '--', ...names]);
        for (const name of names) await rm(folder + '/' + name);
        await manager.reload();
      }

      const ofCall = withUnit('needs.service', free + DOOR + b);
      await putOutside('b.service', free);
      await manager.install([ofCall]);
      await assert.doesNotReject(manager.install([door(++port), ofCall]), 'a unit of the call that names one outside it');
      assert.equal(await stateOf('b.service'), 'active static');
      assert.equal(await stateOf('needs.service'), 'active enabled');
    `,
  },
  // One test for each shape, because each has four installs of up to ten units.
  ...[
    {
      shape: 'a pair',
      units: `[unit('b.service', ''), ...between, unit('needs.service', b)]`,
    },
    {
      shape: 'one that a third one requires',
      units: `[unit('b.service', '', ''), unit('c.service', 'Requires=b.service'), ...between, unit('needs.service', b)]`,
    },
    {
      shape: 'with a oneshot service',
      units: `[once, unit('b.service', ''), ...between, unit('needs.service', b + '\\nRequires=once.service\\nAfter=once.service')]`,
    },
    {
      shape: 'one that the stop of a socket takes down',
      units: `[socket(''), unit('door.service', '', ''), unit('b.service', DOOR, ''), unit('c.service', 'Requires=b.service'), ...between, unit('needs.service', b)]`,
    },
    {
      shape: 'a socket that needs one, with its service',
      units: `[socket('Requisite=b.service'), unit('door.service', ''), ...between, unit('b.service', '')]`,
    },
    {
      shape: 'a socket that needs one, with its service that requires it',
      units: `[socket('Requisite=b.service'), unit('door.service', 'Requires=b.service'), ...between, unit('b.service', '')]`,
    },
    {
      shape: 'a socket that needs one which a third one requires',
      units: `[socket('Requisite=b.service'), unit('door.service', ''), unit('c.service', 'Requires=b.service'), ...between, unit('b.service', '')]`,
    },
    {
      shape: 'a socket that needs one which only its service starts',
      units: `[socket('Requisite=b.service'), unit('door.service', 'Requires=b.service'), ...between, unit('b.service', '', '')]`,
    },
    {
      shape:
        'a socket that needs one which only its service starts and takes down',
      units: `[socket('Requisite=b.service'), unit('door.service', 'Requires=b.service'), ...between, unit('b.service', 'PartOf=door.service', '')]`,
    },
    {
      shape:
        'a socket that needs one which only its service of another name starts',
      units: `[socket('Requisite=b.service\\n[Socket]\\nService=other.service'), unit('other.service', 'Requires=b.service'), ...between, unit('b.service', '', '')]`,
    },
    {
      shape: 'two that name each other',
      units: `[unit('b.service', 'Requisite=needs.service'), ...between, unit('needs.service', 'Requisite=b.service')]`,
    },
  ].map(({ shape, units }) => ({
    behavior: `install() of a unit and of the unit that it names in Requisite= resolves in whatever order the caller gives the files, and a oneshot service that one of them requires runs once: ${shape}`,
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      const b = 'After=b.service\\nRequisite=b.service';
      const unit = (name, text, install = WANTED) => (seconds) => withUnit(name, free + text, install, seconds);
      const once = (seconds) => file('once.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sh -c "sleep 1; echo ran >> ' + scratch + '/once.service"\\n# ' + seconds + '\\n' + WANTED);
      const socket = (text) => (seconds) => file('door.socket', '[Unit]\\n' + text + '\\n' + door(7000 + seconds).text);
      // systemd 259 fails the unit only when it looks before the other one is in the queue. These come between the two, so it does.
      const between = Array.from({ length: 6 }, (_, index) => unit('between' + index + '.service', ''));
      const units = ${units};
      for (const order of [units, units.toReversed()]) {
        const names = order.map((unitOf) => unitOf(600).name);
        let ran = await runs('once.service');
        // The first install finds each unit down, and the second one finds it running.
        for (const seconds of [600, 700]) {
          const label = names.join(' ') + ', ' + seconds;

          await assert.doesNotReject(manager.install(order.map((unitOf) => unitOf(seconds))), label);

          for (const name of names) {
            if (name === 'once.service') assert.equal(await runs(name), ++ran, label);
            else assert.equal(await stateOf(name), order.find((unitOf) => unitOf(600).name === name)(600).text.includes('[Install]') ? 'active enabled' : 'active static', label + ', ' + name);
          }
          assert.deepEqual(await readdir(kept), ['lock'], label);
        }
        await manager.uninstall(names);
      }
    `,
  })),
  {
    behavior:
      'install() of unchanged files starts a socket and its service that are down, in whatever order the caller gives the files',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      const service = withUnit('door.service', free);
      // systemd 259 refuses the socket only when its service is active already. These come between the two, so it is.
      const between = Array.from({ length: 6 }, (_, index) => withUnit('between' + index + '.service', free));
      const shapes = {
        'its service': [door(7450), ...between, service],
        'one that requires its service': [door(7450), withUnit('door.service', free, ''), ...between, withUnit('c.service', free + DOOR)],
        'a service of another name': [file('door.socket', door(7450).text + '\\n[Socket]\\nService=other.service'), ...between, withUnit('other.service', free)],
        'its service, which alone starts the Requisite= unit of the socket': [file('door.socket', '[Unit]\\nRequisite=b.service\\n' + door(7450).text), ...between, withUnit('door.service', free + 'Requires=b.service'), withUnit('b.service', free, '')],
      };
      for (const [shape, files] of Object.entries(shapes))
        for (const order of [files, files.toReversed()]) {
          const names = order.map(({ name }) => name);
          const label = shape + ': ' + names.join(' ');
          await manager.install(order);
          await manager.systemctl(['stop', '--', ...names]);

          await assert.doesNotReject(manager.install(order), label);

          for (const { name, text } of order) assert.equal(await stateOf(name), text.includes('[Install]') ? 'active enabled' : 'active static', label + ', ' + name);
          assert.deepEqual(await readdir(kept), ['lock'], label);
          await manager.uninstall(names);
        }
    `,
  },
  {
    behavior:
      'install() asks systemd the same number of questions for each unit that a chain of Requires= or Requisite= gets',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      const { systemctl } = manager;
      for (const relation of ['Requires', 'Requisite']) {
        const asked = [];
        for (const length of [3, 6, 9]) {
          const chain = (seconds) => Array.from({ length }, (_, index) => {
            const before = 'link' + (index - 1) + '.service';
            return withUnit('link' + index + '.service', free + (index === 0 ? '' : relation + '=' + before + '\\nAfter=' + before), WANTED, seconds);
          });
          await manager.install(chain(600));
          let questions = 0;
          manager.systemctl = (args, options) => {
            if (args[0] === 'show') questions++;
            return systemctl.call(manager, args, options);
          };

          await manager.install(chain(700));

          manager.systemctl = systemctl;
          asked.push(questions);
          await manager.uninstall(chain(700).map(({ name }) => name));
        }
        const [three, six, nine] = asked;
        assert.ok(six > three, relation + ': ' + asked.join(' '));
        assert.equal(nine - six, six - three, relation + ': ' + asked.join(' '));
      }
    `,
  },
  {
    behavior:
      'install() leaves a unit outside the call down whose Requisite= unit stays down, with each unit that needs it, and starts the others',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      await manager.install([door(7430), withUnit('door.service', free, '')]);
      await putOutside('own.service', free);
      for (const [index, unit] of ['After=door.service\\nRequisite=door.service', DOOR + 'RefuseManualStart=yes'].entries()) {
        await put('b.service', withUnit('b.service', free + unit, '').text);
        await put('starter.service', withUnit('starter.service', free + 'Wants=b.service', '').text);
        await new Service(manager, 'starter.service').start();
        await putOutside('needs.service', free + 'After=b.service\\nRequisite=b.service');
        await putOutside('behind.service', free + 'After=needs.service\\nRequires=needs.service');
        await putOutside('asks.service', free + 'After=needs.service\\nRequisite=needs.service');
        const down = ['b.service', 'needs.service', 'behind.service', 'asks.service'];
        for (const name of down) assert.equal(await stateOf(name), 'active static', unit + name);

        await assert.doesNotReject(manager.install([door(7431 + index)]), unit);

        assert.equal(await stateOf('door.socket'), 'active enabled', unit);
        assert.equal(await stateOf('own.service'), 'active static', unit);
        for (const name of down) assert.equal(await stateOf(name), 'inactive static', unit + name);
        assert.deepEqual(await readdir(kept), ['lock'], unit);
        await new Service(manager, 'starter.service').stop();
      }

      // The start of starter.service would start b.service, but what that one requires is gone.
      runTransient('/bin/sleep', '600');
      await put('b.service', withUnit('b.service', free + DOOR + 'RefuseManualStart=yes\\nAfter=gone.service\\nRequires=gone.service', '').text);
      await putOutside('starter.service', free + 'Wants=b.service');
      await putOutside('needs.service', free + 'After=b.service\\nRequisite=b.service');

      await assert.doesNotReject(manager.install([door(7433)]), 'a Requisite= unit that needs one which is gone');

      assert.equal(await stateOf('starter.service'), 'active static');
      for (const name of ['b.service', 'needs.service']) assert.equal(await stateOf(name), 'inactive static', name);
      assert.equal(await stateOf('door.socket'), 'active enabled');

      // Only starter.service would start b.service, and it stays down itself.
      await put('z.service', withUnit('z.service', free + 'After=door.service\\nRequisite=door.service', '').text);
      await put('b.service', withUnit('b.service', free + DOOR + 'RefuseManualStart=yes', '').text);
      await new Service(manager, 'z.service').start();
      await put('starter.service', withUnit('starter.service', free + DOOR + 'Wants=b.service\\nAfter=z.service\\nRequisite=z.service', '').text);
      await new Service(manager, 'starter.service').restart();
      await new Service(manager, 'needs.service').start();

      await assert.doesNotReject(manager.install([door(7434)]), 'a Requisite= unit that only a unit which stays down starts');

      for (const name of ['z.service', 'starter.service', 'b.service', 'needs.service']) assert.equal(await stateOf(name), 'inactive static', name);
      assert.equal(await stateOf('door.socket'), 'active enabled');

      // A unit of the call is not left out.
      await put('starter.service', withUnit('starter.service', free + DOOR + 'Wants=b.service', '').text);
      const ofCall = withUnit('needs.service', free + DOOR + 'After=b.service\\nRequisite=b.service');
      await new Service(manager, 'starter.service').restart();
      await manager.install([ofCall]);
      await new Service(manager, 'starter.service').stop();
      await assert.rejects(manager.install([door(7435), ofCall]), (error) => error instanceof ProgramFailedError && error.exitCode === 1);
    `,
  },
  {
    behavior:
      'install() starts a unit outside the call again that requires a unit which still runs, although the Requisite= unit of that one failed',
    module: `
      ${TRANSIENT}
      await manager.install([door(7440), sleeper('door.service', '')]);
      await put('asked.service', sleeper('asked.service', '').text);
      await put('runs.service', withUnit('runs.service', 'After=asked.service\\nRequisite=asked.service', '').text);
      for (const name of ['asked.service', 'runs.service']) await new Service(manager, name).start();
      await putOutside('needs.service', 'After=runs.service\\nRequires=runs.service');
      await manager.systemctl(['kill', '--signal=KILL', '--', 'asked.service']);
      await until('asked.service', 'failed static');
      assert.equal(await stateOf('runs.service'), 'active static');
      const { InvocationID } = await factsOf('needs.service');

      await assert.doesNotReject(manager.install([door(7441)]), 'the install');

      assert.equal(await stateOf('needs.service'), 'active static');
      assert.notEqual((await factsOf('needs.service')).InvocationID, InvocationID);
      assert.equal(await stateOf('door.socket'), 'active enabled');
    `,
  },
  {
    behavior:
      'install() after a call that was aborted while the stop of a unit outside it still waits leaves that unit down when its Requisite= unit failed',
    module: `
      ${TRANSIENT}
      await manager.install([door(7450), sleeper('door.service', '')]);
      await put('asked.service', sleeper('asked.service', '').text);
      await new Service(manager, 'asked.service').start();
      // With no order between the two, door.service is down before it.
      await put('outside.service', withUnit('outside.service', 'Requires=door.service\\nAfter=asked.service\\nRequisite=asked.service', '').text);
      await new Service(manager, 'outside.service').start();
      // systemd stops it before outside.service.
      await put('slow.service', withUnit('slow.service', 'PartOf=outside.service\\nAfter=outside.service', '').text + 'ExecStop=/bin/sleep 5\\n');
      await new Service(manager, 'slow.service').start();
      await manager.systemctl(['kill', '--signal=KILL', '--', 'asked.service']);
      await until('asked.service', 'failed static');
      const ending = new AbortController();
      const first = assert.rejects(manager.install([door(7451)], { signal: ending.signal }), (error) => error === ending.signal.reason);
      await until('slow.service', 'deactivating static');
      await until('door.service', 'inactive static');
      ending.abort();
      await first;
      assert.equal(await stateOf('outside.service'), 'active static');

      await assert.doesNotReject(manager.install([door(7451)]), 'the install');

      await until('outside.service', 'inactive static');
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'installs in a row start a transient unit again past its start limit, one that another unit names and one that fails at each stop',
    module: `
      ${TRANSIENT}
      const LIMIT = ['-p', 'StartLimitIntervalSec=1h', '-p', 'StartLimitBurst=2'];
      await manager.install([door(7360), withUnit('door.service', 'StartLimitIntervalSec=0', '')]);
      const installs = async (kind, port) => {
        for (const index of [0, 1, 2]) {
          const { InvocationID } = await factsOf('gone.service');
          await assert.doesNotReject(manager.install([door(port + index)]), kind + ', install ' + index);
          const after = await factsOf('gone.service');
          assert.equal(after.ActiveState, 'active', kind);
          assert.notEqual(after.InvocationID, InvocationID, kind);
          assert.deepEqual(await readdir(kept), ['lock'], kind);
        }
      };

      runTransient(...LIMIT, '/bin/sleep', '600');
      await put('keeper.service', withUnit('keeper.service', 'Wants=gone.service', '').text);
      await new Service(manager, 'keeper.service').start();
      await installs('is named', 7361);

      await new Service(manager, 'keeper.service').stop();
      await rm(folder + '/keeper.service');
      await manager.reload();
      await new Service(manager, 'gone.service').stop();
      runTransient(...LIMIT, '-p', 'KillSignal=SIGKILL', '/bin/sleep', '600');
      await installs('fails at its stop', 7365);
    `,
  },
  {
    behavior:
      'installs in a row start a transient timer again past its start limit when another unit names it',
    module: `
      ${TRANSIENT}
      await manager.install([door(7380), withUnit('door.service', 'StartLimitIntervalSec=0', '')]);
      const properties = ['Requires=door.service', 'After=door.service', 'StartLimitIntervalSec=1h', 'StartLimitBurst=2'];
      execFileSync('systemd-run', [isRoot ? '--system' : '--user', '--unit=tick', '--on-calendar=yearly', ...properties.map((property) => '--timer-property=' + property), '/bin/true'], { stdio: 'pipe' });
      await put('keeper.service', withUnit('keeper.service', 'Wants=tick.timer', '').text);
      await new Service(manager, 'keeper.service').start();

      for (const index of [1, 2, 3]) {
        await assert.doesNotReject(manager.install([door(7380 + index)]), 'install ' + index);
        assert.equal((await factsOf('tick.timer')).ActiveState, 'active', 'install ' + index);
        assert.deepEqual(await readdir(kept), ['lock'], 'install ' + index);
      }
    `,
  },
  {
    behavior:
      'install() rejects when a transient unit that a call left down is failed and at its start limit, and that unit stays in memory',
    module: `
      ${TRANSIENT}
      await manager.install([door(7370), sleeper('door.service', '')]);
      runTransient('-p', 'StartLimitIntervalSec=1h', '-p', 'StartLimitBurst=2', '-p', 'KillSignal=SIGKILL', '/bin/sleep', '600');
      const { systemctl } = manager;
      manager.systemctl = async (args, options) => {
        const stdout = await systemctl.call(manager, args, options);
        if (args[0] === 'stop') throw new Error('ended after the stop');
        return stdout;
      };
      await assert.rejects(manager.install([door(7371)]), /ended after the stop/);
      manager.systemctl = systemctl;
      const gone = new Service(manager, 'gone.service');
      await gone.start();
      await gone.stop();
      await gone.start();
      await gone.stop();

      for (const call of ['the install', 'the same install again']) {
        await assert.rejects(manager.install([door(7371)]), (error) => error instanceof ProgramFailedError && error.exitCode === 1, call);
        const { ActiveState, LoadState } = await factsOf('gone.service');
        assert.deepEqual([LoadState, ActiveState], ['loaded', 'failed'], call);
        assert.equal(await stateOf('door.socket'), 'active disabled', call);
      }
    `,
  },
  {
    behavior:
      'install() starts the others when a transient unit goes just before their start, and rejects after one run of a unit of the call that fails',
    module: `
      ${TRANSIENT}
      const { systemctl } = manager;
      const forget = (run) => run(['reset-failed', '--', 'gone.service']);
      const once = await failedOnce(door(7330), sleeper('door.service', ''));
      await putOutside('own.service');
      await runFailing();
      let listed;
      beforeStart(async (run) => {
        listed = await readFile(kept + '/start-list', 'utf8');
        await forget(run);
      });

      await assert.doesNotReject(manager.install([door(7331)]), 'the install');

      assert.deepEqual(listed.split('\\n').toSorted(), ['door.socket gone.service', 'door.socket own.service']);
      assert.equal((await factsOf('gone.service')).LoadState, 'not-found');
      assert.equal(await stateOf('own.service'), 'active static');
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);

      manager.systemctl = systemctl;
      await rm(scratch + '/trapped');
      await runFailing();
      const before = await runs('once.service');
      beforeStart(forget);
      await assert.rejects(manager.install([door(7332), once]), (error) => error instanceof ProgramFailedError && error.exitCode === 1);
      assert.equal(await runs('once.service'), before + 1);
    `,
  },
  {
    behavior:
      'install() rejects when a unit of the call goes just before its start',
    module: `
      ${TRANSIENT}
      const down = sleeper('down.service');
      await manager.install([door(7340), sleeper('door.service', ''), down]);
      await putOutside('own.service');
      await new Service(manager, 'down.service').stop();
      beforeStart(async (run) => {
        await rm(folder + '/down.service');
        await run(['daemon-reload']);
      });

      await assert.rejects(manager.install([door(7341), down]), (error) => error instanceof ProgramFailedError && error.exitCode === 5);

      assert.equal(await stateOf('door.socket'), 'active disabled');
    `,
  },
  {
    behavior:
      'install() after a call that was aborted while a unit outside it still stops starts that unit again',
    module: `
      ${CALLER}
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      await manager.install([door(7200), sleeper('door.service', '')]);
      const outside = withUnit('outside.service', 'Requires=door.service', '');
      // With no order between the two, door.service is down before it.
      await put(outside.name, outside.text + 'ExecStop=/bin/sleep 5\\n');
      await new Service(manager, 'outside.service').start();
      const ending = new AbortController();
      const first = assert.rejects(manager.install([door(7201)], { signal: ending.signal }), (error) => error === ending.signal.reason);
      await until('outside.service', 'deactivating static');
      await until('door.service', 'inactive static');
      ending.abort();
      await first;
      assert.equal(await stateOf('outside.service'), 'deactivating static');

      await manager.install([door(7201)]);

      assert.equal(await stateOf('outside.service'), 'active static');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'install() after a call that was aborted while the stop of a unit outside it still waits for another one keeps that unit running',
    module: `
      ${CALLER}
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      await manager.install([door(7220), sleeper('door.service', '')]);
      await put('outside.service', withUnit('outside.service', 'Requires=door.service', '').text);
      // systemd stops it before outside.service.
      await put('slow.service', withUnit('slow.service', 'PartOf=outside.service\\nAfter=outside.service', '').text + 'ExecStop=/bin/sleep 5\\n');
      await new Service(manager, 'outside.service').start();
      await new Service(manager, 'slow.service').start();
      const { MainPID } = await factsOf('outside.service');
      const ending = new AbortController();
      const first = assert.rejects(manager.install([door(7221)], { signal: ending.signal }), (error) => error === ending.signal.reason);
      await until('slow.service', 'deactivating static');
      await until('door.service', 'inactive static');
      ending.abort();
      await first;
      assert.equal(await stateOf('outside.service'), 'active static');
      assert.equal(await stateOf('slow.service'), 'deactivating static');

      await manager.install([door(7221)]);

      // The start of slow.service came after its stop, and so after a stop of outside.service.
      assert.equal(await stateOf('slow.service'), 'active static');
      assert.equal(await stateOf('outside.service'), 'active static');
      assert.equal((await factsOf('outside.service')).MainPID, MainPID);
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'install() from inside a unit resolves when an ended oneshot service is between that unit and one that restarts, and rejects when a stop goes on behind it or the call starts it again',
    module: `
      ${CALLER}
      const FREE = 'StartLimitIntervalSec=0\\n';
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const x = (seconds) => withUnit('x.service', FREE, WANTED, seconds);
      const starter = (seconds) => withUnit('starter.service', FREE + 'Wants=ended.service', WANTED, seconds);
      const tells = (seconds) => withUnit('tells.service', FREE + 'PropagatesStopTo=app.service', WANTED, seconds);
      await manager.install([x(600), door(7230), withUnit('door.service', FREE, '')]);
      await put('ended.service', '[Unit]\\n' + FREE + 'Requires=x.service door.service\\nAfter=x.service door.service\\n[Service]\\nType=oneshot\\nExecStart=/bin/true\\n');
      await manager.install([starter(600), tells(600)]);
      await manager.install([file('app.service', '[Unit]\\n' + FREE + 'Requires=ended.service\\nAfter=ended.service\\n[Service]\\nExecStart=' + CALL + ' stays\\n' + WANTED)]);
      // Its first start must not take the work of the next one.
      await answerOf('the first start of app.service');

      assert.equal(await said('restart', 'app.service', 'install', [x(700)]), 'resolved');
      assert.equal(await program('x.service'), '700');
      assert.equal(await stateOf('ended.service'), 'inactive static');
      assert.equal(await stateOf('app.service'), 'active enabled');

      assert.equal(await said('restart', 'app.service', 'install', [door(7231)]), 'CallerUnitError app.service before the write');
      assert.equal(await stateOf('door.service'), 'active static');

      // systemd 259 can restart x.service while ended.service runs again.
      assert.equal(await said('restart', 'app.service', 'install', [starter(700), x(800)]), 'CallerUnitError app.service after the reload');
      assert.equal(await program('x.service'), '700');
      assert.equal(await program('starter.service'), '600');

      // A restart gives this relation on as a stop.
      assert.equal(await said('restart', 'app.service', 'install', [tells(700)]), 'CallerUnitError app.service before the write');
      assert.equal(await program('tells.service'), '600');
      assert.equal(await stateOf('app.service'), 'active enabled');
    `,
  },
  {
    behavior:
      'install() from inside a unit that requires a changed one resolves while that one refuses a stop or a start, and rejects when its new file does not or when it is a new unit',
    module: `
      ${CALLER}
      /** Its first start makes a call that changes nothing. */
      const started = async (unit) => {
        await rm(scratch + '/answer', { force: true });
        await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
        await manager.install([file('app.service', '[Unit]\\nStartLimitIntervalSec=0\\n' + unit + '\\n[Service]\\nExecStart=' + CALL + ' stays\\n' + WANTED)]);
        await answerOf('the first start of app.service');
      };
      for (const refusal of ['RefuseManualStop=yes', 'RefuseManualStart=yes']) {
        const needed = (unit, seconds) => withUnit('needed.service', unit, WANTED, seconds);
        await put('needed.service', needed(refusal, 600).text);
        await started('Requires=needed.service\\nAfter=needed.service');
        const { MainPID } = await factsOf('needed.service');

        assert.equal(await said('restart', 'app.service', 'install', [needed(refusal, 700)]), 'resolved', refusal);
        assert.equal(await said('restart', 'app.service', 'install', [needed('', 800)]), 'CallerUnitError app.service after the reload', refusal);

        assert.equal((await factsOf('needed.service')).MainPID, MainPID, refusal);
        assert.equal(await stateOf('app.service'), 'active enabled', refusal);
        await manager.uninstall(['app.service', 'needed.service']);
      }

      await started('PartOf=new.service');
      assert.equal(await said('restart', 'app.service', 'install', [sleeper('new.service')]), 'CallerUnitError app.service before the write');
      assert.equal(await isThere(folder + '/new.service'), false);
    `,
  },
  {
    behavior:
      'install() from inside a unit rejects for a stop that would not come, and resolves from elsewhere: over a unit that only another one restarts, of a unit whose new file refuses a restart, and of the service of a changed socket that refuses one',
    module: `
      ${CALLER}
      const REFUSALS = ['RefuseManualStop=yes', 'RefuseManualStart=yes'];
      const x = (unit, seconds) => withUnit('x.service', unit, WANTED, seconds);
      const door = (unit, port) => file('door.socket', '[Unit]\\n' + unit + '\\n[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const NEEDS_X = 'Requires=x.service\\nAfter=x.service';
      for (const { ofCaller, old, changed } of [
        { ofCaller: '', old: [x('', 600), withUnit('tells.service', NEEDS_X + '\\nPropagatesStopTo=app.service')], changed: x('', 700) },
        ...REFUSALS.map((refusal) => ({ ofCaller: NEEDS_X, old: [x('', 600)], changed: x(refusal, 700) })),
        ...REFUSALS.map((refusal) => ({
          ofCaller: 'Wants=door.socket\\nRequires=door.service\\nAfter=door.socket door.service',
          old: [door(refusal, 7410), sleeper('door.service', '')],
          changed: door(refusal, 7411),
        })),
      ]) {
        await rm(scratch + '/answer', { force: true });
        await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
        await manager.install(old);
        await manager.install([file('app.service', '[Unit]\\nStartLimitIntervalSec=0\\n' + ofCaller + '\\n[Service]\\nExecStart=' + CALL + ' stays\\n' + WANTED)]);
        // Its first start must not take the work of the next one.
        await answerOf('the first start of app.service');

        assert.equal(await said('restart', 'app.service', 'install', [changed]), 'CallerUnitError app.service before the write', changed.text);

        assert.equal(await readFile(folder + '/' + changed.name, 'utf8'), old[0].text);
        const { MainPID } = await factsOf('app.service');
        await manager.install([changed]);
        assert.equal((await factsOf('app.service')).MainPID, MainPID, changed.text);
        await manager.uninstall(['app.service', ...old.map(({ name }) => name)]);
      }
    `,
  },
  {
    behavior:
      'a call from inside a unit ends that unit when it stops the last one that needs a unit with StopWhenUnneeded=yes, and when a client starts the service of a changed socket just before the stop, and the same call from elsewhere finishes the work',
    module: `
      ${callerScript(`
        import { existsSync } from 'node:fs';
        import { writeFile } from 'node:fs/promises';
        import { connect } from 'node:net';
        import { setTimeout as delay } from 'node:timers/promises';
        setInterval(() => {}, 1e6);
        while (!existsSync(scratch + '/go')) await delay(50);
        const systemctl = manager.systemctl.bind(manager);
        manager.systemctl = async (args, options) => {
          if (args[0] === 'stop' && task.port !== undefined) {
            connect(task.port, '127.0.0.1').on('error', () => {});
            while ((await new systemd.Service(manager, 'door.service').show(['ActiveState'])).ActiveState !== 'active') await delay(50);
          }
          return systemctl(args, options);
        };
        await writeFile(scratch + '/answer', await call());
      `)}
      const until = (name, state) => waitFor(async () => assert.deepEqual([name, await stateOf(name)], [name, state]));
      const app = (unit) => file('app.service', '[Unit]\\n' + unit + '\\n[Service]\\nExecStart=' + CALL + '\\n');
      const endsItself = async (cause) => {
        await writeFile(scratch + '/go', '');
        await waitFor(async () => assert.equal(await stateOf('app.service'), 'inactive static', cause));
        assert.equal(await isThere(scratch + '/answer'), false, cause);
        await rm(scratch + '/go');
      };

      await writeFile(scratch + '/work', JSON.stringify({ work: 'uninstall', args: [['needs.service']] }));
      await manager.install([app('StopWhenUnneeded=yes'), file('needs.service', '[Unit]\\nWants=app.service\\nAfter=app.service\\n' + sleeper('needs.service').text)]);
      assert.equal(await stateOf('app.service'), 'active static');
      await endsItself('StopWhenUnneeded=yes');
      assert.equal(await stateOf('needs.service'), 'inactive disabled');
      await manager.uninstall(['needs.service']);
      assert.deepEqual(await manager.installed(), ['app.service']);

      // With another address, the reload closes the old one, and no client can connect.
      const door = (backlog) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:7420\\nBacklog=' + backlog + '\\n' + WANTED);
      const service = file('door.service', '[Service]\\nExecStart=/bin/sh -c "until test -e ' + scratch + '/ended; do sleep 0.1; done"\\n');
      await writeFile(scratch + '/work', JSON.stringify({ work: 'install', args: [[door(65)]], port: 7420 }));
      await manager.install([door(64), service, app('Requires=door.service\\nAfter=door.service')]);
      await new Service(manager, 'app.service').start();
      await writeFile(scratch + '/ended', '');
      await until('door.service', 'inactive static');
      await rm(scratch + '/ended');
      assert.equal(await stateOf('app.service'), 'active static');
      await endsItself('a client');
      assert.equal(await readFile(kept + '/unfinished', 'utf8'), 'door.socket');
      await manager.install([door(65)]);
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  ...inParts({
    behavior:
      'install() of a unit that lost its [Install], killed after any change and made again, takes it off the list of what an unfinished call starts, and leaves the list of what that one stops',
    module: `
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const ends = (program) => file('ends.service', '[Service]\\nType=oneshot\\nExecStart=/bin/' + program + '\\n' + WANTED);
      const outside = (install) => file('outside.service', '[Unit]\\nRequires=door.service\\nAfter=door.service\\n' + sleeper('outside.service', install).text);
      const next = [door(7241), sleeper('door.service', '')];
      const changes = await eachKill(async (after) => {
        await manager.install([door(7240), sleeper('door.service', ''), outside(WANTED)]);
        await assert.rejects(manager.install([...next, ends('false')]), ProgramFailedError);
        assert.equal(await readFile(kept + '/start-list', 'utf8'), 'door.socket outside.service');
        const changesMade = changesOf('install', after, [outside('')]);

        await manager.install([outside('')]);

        assert.deepEqual((await readdir(kept)).toSorted(), ['lock', 'stop-list', 'unfinished'], 'after ' + after);
        assert.equal(await readFile(kept + '/stop-list', 'utf8'), 'door.socket door.service');
        await manager.install([...next, ends('true')]);
        assert.equal(await stateOf('outside.service'), 'inactive static', 'after ' + after);
        assert.deepEqual(await readdir(kept), ['lock'], 'after ' + after);
        await manager.uninstall(['outside.service', 'door.socket', 'door.service', 'ends.service']);
        return changesMade;
      });
      assert.ok(changes >= 8, String(changes));
    `,
  }),
  {
    behavior:
      'uninstall() of a template takes its instances off the list of what an unfinished call starts, and keeps one with a file of its own',
    module: `
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const ends = (program) => file('ends.service', '[Service]\\nType=oneshot\\nExecStart=/bin/' + program + '\\n' + WANTED);
      const worker = (name) => file(name, '[Unit]\\nRequires=door.service\\nAfter=door.service\\n' + sleeper(name, '').text);
      const next = [door(7251), sleeper('door.service', '')];
      await manager.install([door(7250), sleeper('door.service', ''), worker('worker@.service'), worker('worker@own.service')]);
      for (const name of ['worker@1.service', 'worker@own.service']) await new Service(manager, name).start();
      await assert.rejects(manager.install([...next, ends('false')]), ProgramFailedError);
      assert.deepEqual((await readFile(kept + '/start-list', 'utf8')).split('\\n').toSorted(), ['door.socket worker@1.service', 'door.socket worker@own.service']);

      await manager.uninstall(['worker@.service']);

      assert.equal(await readFile(kept + '/start-list', 'utf8'), 'door.socket worker@own.service');
      await manager.install([worker('worker@.service')]);
      await manager.install([...next, ends('true')]);
      assert.equal(await stateOf('worker@1.service'), 'inactive static');
      assert.equal(await stateOf('worker@own.service'), 'active static');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  ...inParts({
    behavior:
      'an install whose stop takes units outside the call down, killed after any change, is finished by the same install, and they run again',
    module: `
      const set = (port, install) => [
        file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED),
        sleeper('door.service', ''),
        sleeper('loses.service', install),
      ];
      const outside = [['with-door.service', 'door.service'], ['with-loses.service', 'loses.service']];
      const names = outside.map(([name]) => name);
      const changes = await eachKill(async (after) => {
        await manager.install(set(7210, WANTED));
        for (const [name, other] of outside)
          await writeFile(folder + '/' + name, '[Unit]\\nStartLimitIntervalSec=0\\nRequires=' + other + '\\nAfter=' + other + '\\n' + sleeper(name, '').text);
        await manager.reload();
        for (const name of names) await new Service(manager, name).start();
        const changesMade = changesOf('install', after, set(7211, ''));

        await manager.install(set(7211, ''));

        assert.equal(await stateOf('door.socket'), 'active enabled', 'after ' + after);
        for (const name of names) assert.equal(await stateOf(name), 'active static', name + ' after ' + after);
        assert.deepEqual(await readdir(kept), ['lock'], 'after ' + after);
        await manager.uninstall([...names, 'door.socket', 'door.service', 'loses.service']);
        return changesMade;
      });
      assert.ok(changes >= 14, String(changes));
    `,
  }),
  {
    behavior:
      'install() of a changed socket starts its service again, with no client, when that one ran and has an [Install] section and the same file',
    module: `
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const service = sleeper('door.service');
      await manager.install([door(7430), service]);
      const before = await factsOf('door.service');
      assert.equal(before.ActiveState, 'active');

      await manager.install([door(7431), service]);

      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.equal(await stateOf('door.service'), 'active enabled');
      assert.notEqual((await factsOf('door.service')).InvocationID, before.InvocationID);
    `,
  },
  {
    behavior:
      'install() of a changed socket starts its service again when that ran and a unit of the call has Requisite= for it, changed or not, and leaves the service to a client when no unit of the call does or when it did not run',
    module: `
      const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const needs = (seconds) => file('needs.service', '[Unit]\\nRequisite=door.service\\nAfter=door.service\\n' + sleeper('needs.service', WANTED, seconds).text);
      const service = sleeper('door.service', '');
      await manager.install([door(7260), service]);
      await new Service(manager, 'door.service').start();
      await manager.install([needs(600)]);

      for (const { port, seconds } of [{ port: 7261, seconds: 600 }, { port: 7262, seconds: 700 }]) {
        const { MainPID } = await factsOf('door.service');
        await manager.install([door(port), service, needs(seconds)]);

        assert.equal(await stateOf('door.socket'), 'active enabled', String(port));
        assert.equal(await stateOf('door.service'), 'active static', String(port));
        assert.notEqual((await factsOf('door.service')).MainPID, MainPID, String(port));
        assert.equal(await stateOf('needs.service'), 'active enabled', String(port));
        assert.equal(await program('needs.service'), String(seconds));
        assert.deepEqual(await readdir(kept), ['lock'], String(port));
      }

      await manager.install([door(7263), service]);
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.equal(await stateOf('door.service'), 'inactive static');
      assert.equal(await stateOf('needs.service'), 'inactive enabled');

      await assert.rejects(manager.install([door(7264), service, needs(700)]), ProgramFailedError);
      assert.equal(await stateOf('door.socket'), 'active disabled');
      assert.equal(await stateOf('door.service'), 'inactive static');
    `,
  },
  ...[
    { needs: 'an unchanged unit', next: 600 },
    { needs: 'a changed unit', next: 700 },
  ]
    .map(({ needs: which, next }) => ({
      behavior: `an install of a changed socket and ${which} with Requisite= for its service, killed after any change, is finished by the same install, and all three run`,
      module: `
      const set = (port, seconds) => [
        file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED),
        sleeper('door.service', ''),
        file('needs.service', '[Unit]\\nRequisite=door.service\\nAfter=door.service\\n' + sleeper('needs.service', WANTED, seconds).text),
      ];
      const next = set(7271, ${next});
      const changes = await eachKill(async (after) => {
        const [door, service, needs] = set(7270, 600);
        await manager.install([door, service]);
        await new Service(manager, 'door.service').start();
        await manager.install([needs]);
        const changesMade = changesOf('install', after, next);

        await manager.install(next);

        assert.equal(await stateOf('door.socket'), 'active enabled', 'after ' + after);
        assert.equal(await stateOf('door.service'), 'active static', 'after ' + after);
        assert.equal(await stateOf('needs.service'), 'active enabled', 'after ' + after);
        assert.equal(await program('needs.service'), '${next}', 'after ' + after);
        assert.deepEqual(await readdir(kept), ['lock'], 'after ' + after);
        await manager.uninstall(['needs.service', 'door.socket', 'door.service']);
        return changesMade;
      });
      assert.ok(changes >= 14, String(changes));
    `,
    }))
    .flatMap(inParts),
  {
    behavior:
      'an install of a changed socket that ended after its stop is finished by the same install, and the service runs again for a unit with Requisite=, also when a client starts the service before any question for its state',
    module: `
      const set = (port) => [
        file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED),
        sleeper('door.service', ''),
        file('needs.service', '[Unit]\\nRequisite=door.service\\nAfter=door.service\\nStartLimitIntervalSec=0\\n' + sleeper('needs.service').text),
      ];
      const [door, service, needs] = set(7300);
      await manager.install([door, service]);
      await new Service(manager, 'door.service').start();
      await manager.install([needs]);
      const { systemctl } = manager;

      let nth = 0;
      let looks;
      do {
        nth++;
        manager.systemctl = async (args, options) => {
          const stdout = await systemctl.call(manager, args, options);
          if (args[0] === 'stop') throw new Error('ended after the stop');
          return stdout;
        };
        await assert.rejects(manager.install(set(7300 + nth)), /ended after the stop/);
        assert.equal(await stateOf('door.service'), 'inactive static');
        looks = 0;
        manager.systemctl = async (args, options) => {
          if (args.at(-1) === 'door.service' && args.some((arg) => arg.includes('ActiveState')) && ++looks === nth)
            await systemctl.call(manager, ['start', '--', 'door.service'], options);
          return systemctl.call(manager, args, options);
        };

        await assert.doesNotReject(manager.install(set(7300 + nth)), 'at question ' + nth);

        manager.systemctl = systemctl;
        for (const [name, state] of [['door.socket', 'active enabled'], ['door.service', 'active static'], ['needs.service', 'active enabled']])
          assert.equal(await stateOf(name), state, name + ' at question ' + nth);
        assert.deepEqual(await readdir(kept), ['lock'], 'at question ' + nth);
      } while (looks >= nth);
      assert.ok(nth > 2, String(nth));
    `,
  },
  {
    behavior:
      'install() of an unchanged socket that is down while its service runs stops the service and starts the socket, brings back what the stop took down, also after a call that ended there, and stops no service of a socket that refuses a start',
    module: `
      const socket = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
      const service = sleeper('door.service', '');
      const withDoor = (name, relation, install) => file(name, '[Unit]\\n' + relation + '=door.service\\nAfter=door.service\\n' + sleeper(name, install).text);
      const files = [socket(7340), service];
      const statesOf = (...names) => Promise.all(names.map(stateOf));
      const { systemctl } = manager;
      const downWhileServiceRuns = async () => {
        await new Service(manager, 'door.service').start();
        await new Socket(manager, 'door.socket').stop();
        assert.deepEqual(await statesOf('door.socket', 'door.service'), ['inactive enabled', 'active static']);
      };
      await manager.install(files);
      await downWhileServiceRuns();

      await manager.install(files);

      assert.deepEqual(await statesOf('door.socket', 'door.service'), ['active enabled', 'inactive static']);
      assert.deepEqual(await readdir(kept), ['lock']);

      // With its service down, only a start.
      await new Socket(manager, 'door.socket').stop();
      const verbs = watchVerbs();
      await manager.install(files);
      manager.systemctl = systemctl;
      assert.deepEqual(verbs, ['reset-failed', 'start', 'enable']);
      assert.equal(await stateOf('door.socket'), 'active enabled');

      // What the stop of the service takes down comes back, also after a call that ended there.
      await writeFile(folder + '/outside.service', withDoor('outside.service', 'Requires', '').text);
      await manager.reload();
      const needs = withDoor('needs.service', 'Requisite', WANTED);
      await downWhileServiceRuns();
      await new Service(manager, 'outside.service').start();
      await manager.install([needs]);
      manager.systemctl = async (args, options) => {
        const stdout = await systemctl.call(manager, args, options);
        if (args[0] === 'stop') throw new Error('ended after the stop');
        return stdout;
      };
      await assert.rejects(manager.install([...files, needs]), /ended after the stop/);
      manager.systemctl = systemctl;
      const all = ['door.socket', 'door.service', 'needs.service', 'outside.service'];
      assert.deepEqual((await Promise.all(all.map(factsOf))).map(({ ActiveState }) => ActiveState), Array(4).fill('inactive'));

      await manager.install([...files, needs]);

      assert.deepEqual(await statesOf(...all), ['active enabled', 'active static', 'active enabled', 'active static']);
      assert.deepEqual(await readdir(kept), ['lock']);

      // systemd takes no start of this one, so its service goes on.
      const refusing = file('refuses.socket', '[Unit]\\nRefuseManualStart=yes\\n[Socket]\\nListenStream=127.0.0.1:7342\\n' + WANTED);
      const refused = [refusing, sleeper('refuses.service', '')];
      await manager.install(refused);
      await new Service(manager, 'refuses.service').start();
      const later = watchVerbs();
      await manager.install(refused);
      assert.deepEqual(later, ['enable']);
      assert.deepEqual(await statesOf('refuses.socket', 'refuses.service'), ['inactive enabled', 'active static']);
    `,
  },
  {
    behavior:
      'install() of a socket that is down while its service refuses a stop rejects and leaves both as they are, and the same call resolves when the service has ended',
    module: `
      const service = file('door.service', '[Unit]\\nRefuseManualStop=yes\\n' + sleeper('door.service', '').text);
      const files = [file('door.socket', '[Socket]\\nListenStream=127.0.0.1:7410\\n' + WANTED), service];
      await manager.install(files);
      await new Service(manager, 'door.service').start();
      await new Socket(manager, 'door.socket').stop();
      const before = await factsOf('door.service');

      await assert.rejects(manager.install(files), ProgramFailedError);

      assert.equal(await links.state('door.socket'), 'enabled');
      assert.deepEqual(await factsOf('door.service'), before);
      process.kill(Number(before.MainPID));
      await waitForState(new Service(manager, 'door.service'), { activeState: 'inactive' });
      await manager.install(files);
      assert.equal(await stateOf('door.socket'), 'active enabled');
    `,
  },
  {
    behavior:
      'install() of an unchanged socket that is down, from inside its service, rejects and stops nothing',
    module: `
      ${CALLER}
      const door = file('door.socket', '[Socket]\\nListenStream=127.0.0.1:7341\\n' + WANTED);
      const inside = file('door.service', '[Unit]\\nStartLimitIntervalSec=0\\n[Service]\\nExecStart=' + CALL + ' stays\\n');
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      await manager.install([door, inside]);
      await new Service(manager, 'door.service').start();
      await answerOf('the first start of door.service');
      await new Socket(manager, 'door.socket').stop();

      assert.equal(await said('restart', 'door.service', 'install', [door, inside]), 'CallerUnitError door.service before the write');

      assert.equal(await stateOf('door.service'), 'active static');
      assert.equal(await stateOf('door.socket'), 'inactive enabled');
      await manager.install([door, inside]);
      assert.equal(await stateOf('door.socket'), 'active enabled');
    `,
  },
  {
    behavior:
      'install() of a changed socket from inside a unit rejects and stops nothing when that unit has Requisite= for the service, or when the service starts again and that start would stop the unit or wait for it',
    module: `
      ${CALLER}
      const FREE = 'StartLimitIntervalSec=0\\n';
      const REQUISITE = 'Requisite=door.service\\nAfter=door.service\\n';
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      const door = (port, service) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\nService=' + service + '\\n' + WANTED);
      const daemon = (name, unit) => file(name, '[Unit]\\n' + FREE + unit + '[Service]\\nExecStart=' + CALL + ' stays\\n' + WANTED);
      const rejects = async (verb, unit, files, found) => {
        const { MainPID } = await factsOf('door.service');
        assert.equal(await said(verb, unit, 'install', files), 'CallerUnitError ' + unit + ' ' + found);
        assert.equal((await factsOf('door.service')).MainPID, MainPID, unit + ' ' + found);
      };

      const service = withUnit('door.service', FREE, '');
      await manager.install([door(7280, 'door.service'), service]);
      await new Service(manager, 'door.service').start();
      await manager.install([daemon('inside.service', REQUISITE)]);
      // Its first start must not take the work of the next one.
      await answerOf('the first start of inside.service');
      await rejects('restart', 'inside.service', [door(7281, 'door.service'), service], 'before the write');
      assert.equal(await stateOf('inside.service'), 'active enabled');

      // Only the new file of the socket names the service.
      await manager.uninstall(['door.socket']);
      await manager.install([door(7282, 'other.service'), sleeper('other.service', '')]);
      await rejects('restart', 'inside.service', [door(7283, 'door.service'), service], 'after the reload');
      assert.equal(await stateOf('inside.service'), 'active enabled');
      await manager.uninstall(['inside.service', 'door.socket', 'door.service']);

      const needs = withUnit('needs.service', FREE + REQUISITE);
      const pulls = withUnit('door.service', FREE + 'Wants=deep.service\\n', '');
      await put('deep.service', withUnit('deep.service', FREE + 'Conflicts=app.service', '').text);
      await manager.install([door(7284, 'door.service'), pulls]);
      await new Service(manager, 'door.service').start();
      await rm(scratch + '/answer');
      await writeFile(scratch + '/work', JSON.stringify({ work: 'installed', args: [] }));
      await manager.install([needs, daemon('app.service', '')]);
      await answerOf('the first start of app.service');
      await rejects('restart', 'app.service', [door(7285, 'door.service'), pulls, needs], 'after the reload');
      assert.equal(await stateOf('app.service'), 'active enabled');
      assert.equal(await stateOf('needs.service'), 'active enabled');
      await manager.uninstall(['app.service', 'needs.service', 'door.socket', 'door.service']);

      const waits = withUnit('door.service', FREE + 'After=starts.service\\n', '');
      await put('starts.service', '[Unit]\\n' + FREE + '[Service]\\nType=oneshot\\nExecStart=' + CALL + '\\n');
      await manager.install([door(7286, 'door.service'), waits]);
      await new Service(manager, 'door.service').start();
      await manager.install([needs]);
      await rejects('start', 'starts.service', [door(7287, 'door.service'), waits, needs], 'in the queue');
      assert.equal(await stateOf('needs.service'), 'active enabled');
    `,
  },
  {
    behavior:
      'uninstall() of a service takes it off the list of what an unfinished socket stops, so a later unit of that name goes on',
    module: `
      const socket = (service) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:7170\\nService=' + service + '\\n' + WANTED);
      const next = [socket('two.service'), sleeper('two.service', '')];
      await manager.install([socket('one.service'), sleeper('one.service', '')]);
      await new Service(manager, 'one.service').start();
      await assert.rejects(manager.install([...next, REFUSED]), UnitRefusedError);
      assert.deepEqual((await readdir(kept)).toSorted(), ['lock', 'stop-list', 'unfinished']);

      await manager.uninstall(['one.service']);

      assert.deepEqual((await readdir(kept)).toSorted(), ['lock', 'unfinished']);
      await manager.install([sleeper('one.service')]);
      await manager.install(next);
      assert.equal(await stateOf('one.service'), 'active enabled');
      assert.equal(await stateOf('door.socket'), 'active enabled');
    `,
  },
  {
    behavior:
      'install() of a changed socket that names another service stops the old one, also when the call before it failed, and no call for another unit forgets or stops that service',
    module: `
      const socket = (service) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:7130\\nService=' + service + '\\n' + WANTED);
      const next = [socket('two.service'), sleeper('two.service', '')];
      for (const fails of [false, true]) {
        await manager.install([socket('one.service'), sleeper('one.service', '')]);
        await new Service(manager, 'one.service').start();
        if (fails) {
          await assert.rejects(manager.install([...next, REFUSED]), UnitRefusedError);
          await manager.install([sleeper('other.service')]);
          await manager.uninstall(['other.service', 'refused.service']);
          assert.equal(await stateOf('one.service'), 'active static');
        }

        await manager.install(next);

        assert.equal(await stateOf('door.socket'), 'active enabled');
        assert.equal(await stateOf('one.service'), 'inactive static');
        assert.deepEqual(await readdir(kept), ['lock']);
        // A service that no unfinished socket names is left alone.
        await new Service(manager, 'one.service').start();
        await manager.install([{ ...next[0], text: '# new\\n' + next[0].text }]);
        assert.equal(await stateOf('one.service'), 'active static');
        await manager.uninstall(['door.socket', 'one.service', 'two.service']);
      }
    `,
  },
  ...inParts({
    behavior:
      'an install of a socket that names another service, killed after any change, is finished by the same install',
    module: `
      const set = (service) => [
        file('door.socket', '[Socket]\\nListenStream=127.0.0.1:7131\\nService=' + service + '\\n' + WANTED),
        sleeper(service, ''),
      ];
      const changes = await eachKill(async (after) => {
        await manager.install(set('one.service'));
        await new Service(manager, 'one.service').start();
        const changesMade = changesOf('install', after, set('two.service'));

        await manager.install(set('two.service'));

        assert.equal(await stateOf('door.socket'), 'active enabled', 'after ' + after);
        assert.equal(await stateOf('one.service'), 'inactive static', 'after ' + after);
        assert.deepEqual(await readdir(kept), ['lock'], 'after ' + after);
        await manager.uninstall(['door.socket', 'one.service', 'two.service']);
        return changesMade;
      });
      assert.ok(changes >= 12, String(changes));
    `,
  }),
  {
    behavior:
      'install() of a unit that loses its [Install] starts the units outside the call again that require it, and they bring it back',
    module: `
      const needs = (name, unit) => file(name, '[Unit]\\n' + unit + 'After=base.service\\n' + sleeper(name).text);
      const outside = [needs('requires.service', 'Requires=base.service\\n'), needs('bound.service', 'BindsTo=base.service\\n')];
      await manager.install([sleeper('base.service'), ...outside]);

      for (let call = 0; call < 2; call++) {
        await manager.install([sleeper('base.service', '', 700)]);

        for (const { name } of outside) assert.equal(await stateOf(name), 'active enabled', name);
        assert.equal(await stateOf('base.service'), 'active static');
        assert.equal(await program('base.service'), '700');
      }
    `,
  },
  {
    behavior:
      'install() stops a unit that lost its [Install] also when the OnSuccess= of another one starts it at the stop',
    module: `
      const set = (install) => [
        sleeper('a-note.service', install),
        file('job.service', '[Unit]\\nOnSuccess=a-note.service\\nBefore=a-note.service\\n' + sleeper('job.service', install).text),
      ];
      await manager.install(set(WANTED));

      await manager.install(set(''));

      assert.equal(await stateOf('job.service'), 'inactive static');
      assert.equal(await stateOf('a-note.service'), 'inactive static');
    `,
  },
  {
    behavior:
      'install() starts a oneshot service with RemainAfterExit=yes again that a failed call took down',
    module: `
      import { createServer } from 'node:net';
      import { once } from 'node:events';
      const up = counter('up.service', 'RemainAfterExit=yes\\n');
      up.text = '[Unit]\\nRequires=door.service\\nAfter=door.service\\n' + up.text;
      const set = (port) => [
        file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED),
        sleeper('door.service', ''),
        up,
      ];
      await manager.install(set(7132));
      assert.equal(await stateOf('up.service'), 'active enabled');
      const taken = createServer().listen(7133, '127.0.0.1');
      await once(taken, 'listening');
      try {
        await assert.rejects(manager.install(set(7133)), ProgramFailedError);
        assert.equal(await stateOf('up.service'), 'inactive enabled');
      } finally {
        taken.close();
      }
      await once(taken, 'close');

      await manager.install(set(7133));

      assert.equal(await stateOf('up.service'), 'active enabled');
      assert.equal(await runs('up.service'), 2);
    `,
  },
  {
    behavior:
      'install() starts a oneshot service with RemainAfterExit=yes again that somebody stopped, with an unchanged file',
    module: `
      const files = [counter('up.service', 'RemainAfterExit=yes\\n')];
      await manager.install(files);
      await manager.install(files);
      assert.equal(await runs('up.service'), 1);
      await new Service(manager, 'up.service').stop();
      assert.equal(await stateOf('up.service'), 'inactive enabled');

      await manager.install(files);

      assert.equal(await stateOf('up.service'), 'active enabled');
      assert.equal(await runs('up.service'), 2);
    `,
  },
  {
    behavior:
      'install() of a socket with Accept=yes keeps its open connections, with a changed file and with one that somebody disabled',
    module: `
      import { connect } from 'node:net';
      const socket = (word) => file('echo.socket', '[Socket]\\nListenStream=127.0.0.1:7134\\nAccept=yes\\n# ' + word + '\\n' + WANTED);
      const service = file('echo@.service', '[Service]\\nExecStart=/bin/cat\\nStandardInput=socket\\nStandardOutput=socket\\n');
      await manager.install([socket('old'), service]);
      await links.disable(['echo.socket']);
      const client = connect(7134, '127.0.0.1');
      client.on('error', () => {});
      try {
        const echoed = async (word) => {
          let got = '';
          client.on('data', (data) => (got += data));
          client.write(word);
          await waitFor(() => client.closed || assert.equal(got, word));
          return got;
        };
        assert.equal(await echoed('one'), 'one');

        await manager.install([socket('old')]);
        assert.equal(await echoed('two'), 'two');
        await manager.install([socket('new')]);
        assert.equal(await echoed('three'), 'three');

        assert.equal(await stateOf('echo.socket'), 'active enabled');
      } finally {
        client.destroy();
      }
    `,
  },
  {
    behavior:
      'a call rejects when the folder of the lock is a link, or one that another user can enter or owns, and writes nothing',
    module: `
      import { chmod, chown } from 'node:fs/promises';
      const elsewhere = scratch + '/elsewhere';
      await mkdir(elsewhere, { mode: 0o700 });
      const wrong = [
        ...[0o755, 0o710, 0o701].map((mode) => async () => {
          await mkdir(kept);
          await chmod(kept, mode);
        }),
        () => symlink(elsewhere, kept),
        // Only root can give a folder away.
        ...(isRoot ? [async () => { await mkdir(kept, { mode: 0o700 }); await chown(kept, 1001, 1001); }] : []),
      ];
      const isRefused = (error) => error.name === 'PermissionDeniedError' && error.message.includes(kept);
      for (const [index, make] of wrong.entries()) {
        await rm(kept, { recursive: true, force: true });
        await make();

        await assert.rejects(manager.install([sleeper('new.service')]), isRefused, String(index));
        await assert.rejects(manager.uninstall(['new.service']), isRefused, String(index));

        assert.deepEqual(await readdir(kept), []);
        assert.equal(await isThere(folder + '/new.service'), false);
      }
      await rm(kept, { recursive: true });
      await manager.install([sleeper('new.service')]);
      assert.equal(await stateOf('new.service'), 'active enabled');
    `,
  },
  {
    behavior:
      'calls that wait for the lock do their work after the one that holds it, and the last state is that of the last one',
    module: `
      const slow = file('slow.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sleep 2\\n' + WANTED);
      const ends = [];
      const first = manager.install([slow, sleeper('m.service')]).then(() => ends.push('install'));
      await waitForState(new Service(manager, 'slow.service'), { activeState: 'activating' });

      await manager.uninstall(['m.service']).then(() => ends.push('uninstall'));

      await first;
      assert.deepEqual(ends, ['install', 'uninstall']);
      assert.equal((await factsOf('m.service')).LoadState, 'not-found');
      assert.equal(await stateOf('slow.service'), 'inactive enabled');
    `,
  },
  {
    behavior:
      'each call rejects with ELOOP when the folder of the unit files is behind more than 40 symlinks',
    module: `
      import { cp } from 'node:fs/promises';
      const id = { unit: 'here.service', name: '10-a.conf' };
      await manager.install([sleeper('here.service')]);
      await manager.installDropIns([named(id.unit, id.name, 'here')]);
      const far = folder + '.far';
      await cp(folder, far, { recursive: true, verbatimSymlinks: true });
      await rm(folder, { recursive: true });
      let target = far;
      for (let index = 1; index <= 40; index++) {
        await symlink(target, scratch + '/' + index);
        target = scratch + '/' + index;
      }
      await symlink(target, folder);

      for (const call of [
        () => manager.installed(),
        () => manager.install([sleeper('here.service', WANTED, 700)]),
        () => manager.uninstall(['here.service']),
        () => manager.installedDropIns(),
        () => manager.installDropIns([named(id.unit, id.name, 'new')]),
        () => manager.uninstallDropIns([id]),
      ])
        await assert.rejects(call(), { code: 'ELOOP' }, String(call));

      assert.equal(await readFile(far + '/here.service', 'utf8'), sleeper('here.service').text);
      assert.match(await readFile(far + '/here.service.d/10-a.conf', 'utf8'), /=here/);
      assert.equal(await program('here.service'), '600');
    `,
  },
  {
    behavior: 'an aborted signal rejects with its reason and changes nothing',
    module: `
      await manager.install([sleeper('here.service')]);
      const reason = new Error('enough');
      const signal = AbortSignal.abort(reason);
      const isReason = (error) => error === reason;

      await assert.rejects(manager.install([sleeper('new.service')], { signal }), isReason);
      await assert.rejects(manager.uninstall(['here.service'], { signal }), isReason);
      await assert.rejects(manager.installed({ signal }), isReason);

      assert.deepEqual(await manager.installed(), ['here.service']);
      assert.equal((await factsOf('here.service')).ActiveState, 'active');
    `,
  },
];

/** Units of a vendor for both managers. The links that enable them: the vendor ships the one of linked.service, a preset makes the one of preset.service, and a preset leaves idle.service with none. A generator makes made.service. */
const SHIP_VENDOR_UNITS = String.raw`
  set -e
  umask 022
  for kind in system user; do
    folder=/usr/lib/systemd/$kind
    mkdir -p $folder/timers.target.wants /etc/systemd/$kind-preset $folder-generators
    for name in linked preset idle; do
      printf '[Service]\nExecStart=/bin/sleep 500\n[Install]\nWantedBy=timers.target\n' > $folder/$name.service
    done
    ln -s ../linked.service $folder/timers.target.wants/linked.service
    echo 'disable idle.service' > /etc/systemd/$kind-preset/10-idle.preset
    printf '#!/bin/sh\nprintf "[Service]\\nExecStart=/bin/sleep 500\\n" > "$1/made.service"\n' > $folder-generators/made
    chmod 755 $folder-generators/made
  done
`;

const VENDOR_MODULE = `
  await manager.reload();
  await links.preset(['preset.service', 'idle.service']);
  const files = ['linked.service', 'preset.service', 'idle.service', 'made.service'];
  const wantedBy = async (name) => (await new Service(manager, name).show(['WantedBy'])).WantedBy;
  const linkOf = (place, name) => readlink(place + '/timers.target.wants/' + name).catch((error) => error.code);
  const vendors = '/usr/lib/systemd/' + (isRoot ? 'system' : 'user');

  for (const options of [{}, { runtime: true }]) {
    await manager.install(files.map((name) => sleeper(name, '[Install]\\nWantedBy=paths.target\\n')), options);
    for (const name of files) assert.match(await wantedBy(name), /paths.target/);

    await manager.uninstall(files, options);

    assert.deepEqual(await Promise.all(files.map(wantedBy)), ['timers.target', 'timers.target', '', '']);
    assert.equal(await linkOf(folder, 'preset.service'), vendors + '/preset.service');
    assert.equal(await links.state('linked.service'), 'enabled');
    assert.equal(await links.state('idle.service'), 'disabled');
    assert.equal(await links.state('made.service'), 'generated');
    for (const name of files) {
      assert.equal(await linkOf(runtime, name), 'ENOENT');
      assert.notEqual(await linkOf(folder, name), '/dev/null');
      const { FragmentPath } = await new Service(manager, name).show(['FragmentPath']);
      assert.ok(!FragmentPath.startsWith(folder) && !FragmentPath.startsWith(runtime), FragmentPath);
      assert.equal((await factsOf(name)).ActiveState, 'inactive');
    }
  }
`;

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    [ROOT, RUNNER].flatMap((login) =>
      BEHAVIORS.map((row) => ({ ...row, distribution, login })),
    ),
  ),
  ({ behavior, module, distribution, login }) =>
    test(`${behavior}, as ${login.User} on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);

      // Act and assert
      await runProgram(machine, login, PRELUDE + module);
    }),
);

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    [ROOT, RUNNER].map((login) => ({ distribution, login })),
  ),
  ({ distribution, login }) =>
    test(`uninstall() of a file that replaced a unit of the vendor gives that unit back, enabled as the presets say, as ${login.User} on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);
      const ship = await machine.exec({
        Cmd: ['sh', '-c', SHIP_VENDOR_UNITS],
        ...ROOT,
      });
      assert.equal(ship.exitCode, 0, ship.output);

      // Act and assert
      await runProgram(machine, login, PRELUDE + VENDOR_MODULE);
    }),
);

/** A generator for both managers: at the reload after an install wrote `sleep 700`, it makes a unit file of that name in a folder that systemd reads first. */
const SHIP_LATE_GENERATOR = String.raw`
  set -e
  umask 022
  for kind in system user; do
    generators=/etc/systemd/$kind-generators
    folder=/etc/systemd/system
    if [ $kind = user ]; then folder=/home/runner/.config/systemd/user; fi
    mkdir -p $generators
    printf '#!/bin/sh\nfor name in late.service late@.service; do\n  if grep -qs "sleep 700" "%s/$name"; then printf "[Service]\\nExecStart=/bin/sleep 500\\n" > "$2/$name"; fi\ndone\n' $folder > $generators/late
    chmod 755 $generators/late
  done
`;

const LATE_MODULE = `
  await manager.install([sleeper('late.service'), sleeper('late@.service', '')]);
  const { InvocationID, MainPID } = await factsOf('late.service');

  for (const name of ['late.service', 'late@.service']) {
    await assert.rejects(
      manager.install([sleeper(name, WANTED, 700), counter('beside.service')]),
      (error) => error instanceof UnitShadowedError && error.unit === name && error.by.endsWith('/generator.early/' + name),
    );

    assert.equal(await readFile(folder + '/' + name, 'utf8'), sleeper(name, WANTED, 700).text);
    assert.equal(await stateOf('beside.service'), 'inactive disabled');
    assert.equal(await runs('beside.service'), 0);
  }

  const after = await factsOf('late.service');
  assert.deepEqual([after.InvocationID, after.MainPID, after.ActiveState], [InvocationID, MainPID, 'active']);
  assert.equal(await program('late.service'), '600');
`;

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    [ROOT, RUNNER].map((login) => ({ distribution, login })),
  ),
  ({ distribution, login }) =>
    test(`install() rejects for a unit and for a template that a generator shadows at the reload, and starts and enables nothing, as ${login.User} on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);
      const ship = await machine.exec({
        Cmd: ['sh', '-c', SHIP_LATE_GENERATOR],
        ...ROOT,
      });
      assert.equal(ship.exitCode, 0, ship.output);

      // Act and assert
      await runProgram(machine, login, PRELUDE + LATE_MODULE);
    }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a user who is not root cannot open the lock of the system manager, and an install and an uninstall() of root go through while that user tries, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
      ${PRELUDE}
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      await manager.install([sleeper('first.service')]);
      const reader = spawn(process.execPath, ['--input-type=module', '--eval', \`
        import { DatabaseSync } from 'node:sqlite';
        const codes = new Set();
        const held = [];
        setInterval(() => {
          try {
            const database = new DatabaseSync('/run/zukhruf-systemd/lock', { readOnly: true });
            database.exec('BEGIN');
            database.prepare('SELECT count(*) FROM sqlite_schema').get();
            held.push(database);
          } catch (error) {
            codes.add(error.errcode);
          }
        }, 5);
        process.once('SIGTERM', () => {
          console.log(held.length, [...codes].join());
          process.exit();
        });
        console.log('ready');
      \`], { uid: 1001, gid: 1001, cwd: '/' });
      let said = '';
      reader.stdout.on('data', (text) => (said += text));
      await waitFor(() => assert.match(said, /ready/));
      const signal = AbortSignal.timeout(20_000);

      await manager.install([sleeper('first.service', WANTED, 700)], { signal });
      await manager.uninstall(['first.service'], { signal });

      reader.kill();
      await once(reader, 'close');
      // SQLITE_CANTOPEN
      assert.equal(said, 'ready\\n0 14\\n');
    `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a call from a unit of the other manager rejects when it would stop the user manager above that unit, and resolves for a unit of the same name, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
      ${PRELUDE}
      import { execFileSync } from 'node:child_process';
      import { chmod } from 'node:fs/promises';
      await chmod(scratch, 0o755);
      ${callerScript('console.log(await call());')}
      /** What a call says from a transient service that systemd-run starts with these options. */
      const said = async (runtime, options, work, ...args) => {
        await writeFile(scratch + '/work', JSON.stringify({ work, args }));
        return execFileSync(
          'systemd-run',
          ['--quiet', '--pipe', '--wait', '--setenv=XDG_RUNTIME_DIR=' + runtime, ...options, process.execPath, script, scratch],
          { encoding: 'utf8', env: { ...process.env, XDG_RUNTIME_DIR: runtime } },
        ).trimEnd();
      };

      // A unit of the system manager calls the user manager of runner.
      const ofSystem = (...call) => said('/run/user/1001', ['--unit=same.service', '--property=User=runner'], ...call);
      assert.equal(await ofSystem('install', [sleeper('same.service')]), 'resolved');
      assert.equal(await ofSystem('install', [sleeper('same.service', WANTED, 700)]), 'resolved');
      assert.equal(await ofSystem('uninstall', ['same.service']), 'resolved');

      await mkdir(folder + '/user@0.service.d', { recursive: true });
      await writeFile(folder + '/user@0.service.d/base.conf', '[Unit]\\nRequires=base.service\\nAfter=base.service\\n');
      await manager.install([sleeper('base.service')]);
      await new Service(manager, 'user@0.service').start();
      // A unit of the user manager of root calls the system manager.
      const ofUser = (...call) => said('/run/user/0', ['--user', '--unit=inner.service'], ...call);
      assert.equal(await ofUser('install', [sleeper('other.service')]), 'resolved');
      assert.equal(await ofUser('install', [sleeper('base.service', WANTED, 700)]), 'CallerUnitError user@0.service before the write');
      assert.equal(await ofUser('uninstall', ['base.service']), 'CallerUnitError user@0.service before the write');
      assert.equal(await program('base.service'), '600');
      assert.equal(await stateOf('base.service'), 'active enabled');
    `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`install() and uninstall() of a user manager that is not running, or that ends before the question for the unit of the caller, reject with ManagerUnavailableError, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
      ${PRELUDE}
      const unavailable = { name: 'ManagerUnavailableError' };
      await manager.install([sleeper('up.service')]);
      const systemctl = manager.systemctl.bind(manager);
      const isUp = () => systemctl(['show', '--property=Version']).then(() => true, () => false);
      let asked = 0;
      manager.systemctl = async (args, options) => {
        if (args[0] === 'whoami') {
          asked++;
          await systemctl(['exit']);
          await waitFor(async () => assert.equal(await isUp(), false));
        }
        return systemctl(args, options);
      };

      // Only a new unit: the \`disable\` of a changed one would reject before any write too.
      await assert.rejects(manager.install([sleeper('fresh.service')]), unavailable);
      assert.equal(asked, 1);
      assert.equal(await isThere(folder + '/fresh.service'), false);
      assert.equal(await isThere(kept + '/unfinished'), false);
      await assert.rejects(manager.install([sleeper('up.service', WANTED, 700)]), unavailable);
      await assert.rejects(manager.install([sleeper('late.service')]), unavailable);
      await assert.rejects(manager.uninstall(['up.service']), unavailable);

      assert.equal(asked, 1);
      assert.equal(await isThere(folder + '/late.service'), false);
      assert.equal(await readFile(folder + '/up.service', 'utf8'), sleeper('up.service').text);
    `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`install() of a user manager whose XDG_CONFIG_HOME has a ".." and a space writes and loads a unit with no [Install], which systemctl cannot enable there, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    const move = await machine.exec({
      Cmd: [
        'sh',
        '-c',
        String.raw`
          set -e
          install -d -o runner -g runner /home/runner/x '/home/runner/my cfg' /etc/systemd/system/user@1001.service.d
          printf '[Service]\nEnvironment="XDG_CONFIG_HOME=/home/runner/x/../my cfg"\n' > /etc/systemd/system/user@1001.service.d/home.conf
          systemctl daemon-reload
          systemctl restart user@1001.service
        `,
      ],
      ...ROOT,
    });
    assert.equal(move.exitCode, 0, move.output);

    // Act and assert
    await runProgram(
      machine,
      RUNNER,
      `
      ${PRELUDE}
      for (const seconds of [600, 700]) await manager.install([sleeper('moved.service', '', seconds)]);
      await new Service(manager, 'moved.service').start();
      assert.ok((await manager.folder()).includes('/../'));
      assert.equal(await isThere('/home/runner/my cfg/systemd/user/moved.service'), true);
      assert.equal(await program('moved.service'), '700');
      await assert.rejects(manager.install([sleeper('moved.service')]), (error) => error instanceof ProgramFailedError && error.args.includes('enable'));
    `,
    );
  }),
);

void test('a name that is no name of a unit file rejects before anything runs', async () => {
  // Arrange
  const manager = new UserManager({ env: {}, clock: globalThis });
  const names = ['../a.service', 'a b.service', 'x/a@.service'] as const;

  // Act
  const calls = await Promise.allSettled(
    names.map((name) =>
      manager.install([{ manager: 'any', name, text: '# a comment' }]),
    ),
  );

  // Assert
  for (const call of calls) {
    assert.equal(call.status, 'rejected');
    assert.ok(call.reason instanceof RangeError);
  }
});

void test('two files of one name reject with the name before anything runs', async () => {
  // Arrange
  const manager = new UserManager({ env: {}, clock: globalThis });
  const file = { manager: 'any', name: 'a.service', text: '# old' } as const;

  // Act
  const call = manager.install([file, { ...file, text: '# new' }]);

  // Assert
  await assert.rejects(
    call,
    (error) => error instanceof RangeError && error.message.includes(file.name),
  );
});

void test('an empty text rejects with the name before anything runs', async () => {
  // Arrange
  const manager = new UserManager({ env: {}, clock: globalThis });

  // Act
  const call = manager.install([
    { manager: 'any', name: 'a.service', text: '' },
  ]);

  // Assert
  await assert.rejects(
    call,
    (error) =>
      error instanceof RangeError && error.message.includes('a.service'),
  );
});

void test('a drop-in that systemd would never read, and two of one path, reject before anything runs', async () => {
  // Arrange
  const manager = new UserManager({ env: {}, clock: globalThis });
  const file = {
    manager: 'any',
    unit: 'a.service',
    name: '10-a.conf',
    text: '# old',
  } as const;

  // Act
  const calls = await Promise.allSettled([
    manager.installDropIns([{ ...file, unit: '../a.service' }]),
    manager.installDropIns([{ ...file, unit: 'a b.service' }]),
    manager.installDropIns([{ ...file, name: '.hidden.conf' }]),
    manager.installDropIns([{ ...file, name: '.conf' }]),
    manager.installDropIns([{ ...file, name: 'b/10-a.conf' }]),
    manager.installDropIns([file, { ...file, text: '# new' }]),
  ]);

  // Assert
  for (const call of calls) {
    assert.equal(call.status, 'rejected');
    assert.ok(call.reason instanceof RangeError);
    assert.doesNotMatch(call.reason.message, /# (?:old|new)/);
  }
});
