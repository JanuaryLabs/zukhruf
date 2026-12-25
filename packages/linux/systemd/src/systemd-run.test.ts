import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import type {
  ExecKeys,
  ResourceControlKeys,
  SystemExecKeys,
} from './directives.generated.ts';
import {
  SystemdRun,
  type TransientScope,
  type TransientService,
  type TransientTrigger,
  type TriggeredService,
  type UnreadKey,
} from './systemd-run.ts';
import {
  DISTRIBUTIONS,
  type Distribution,
  type Login,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';
import { specified } from './values.ts';

const OPTIONS = { env: {}, clock: globalThis };

/** `module` gets `run`, a SystemdRun of the manager of `scope`, `manager`, `show(unit, ...names)`, `tied(command, input)`, which runs a command to its end, and the waits of `WAIT_FOR`, and asserts what the calls give. */
const OUTCOMES: {
  outcome: string;
  login: Login;
  scope: '--user' | '--system';
  module: string;
}[] = [
  {
    outcome:
      'service() starts a program that gets each word as it is written, with the keys of its unit',
    login: RUNNER,
    scope: '--user',
    module: `
      const words = ['100%', '%h', '%%', '$HOME', '\${HOME}', '$$', '', ' a  b ', '"', "'", '\\\\', '\\\\n', 'a\\nb', '\\t', ';', '-x', '--', 'مرحبا', '😀'];
      const write = "require('node:fs').writeFileSync('/tmp/words', JSON.stringify([process.argv.slice(1), process.env.A, process.env.HOME]))";
      await run.service({
        name: 'words.service',
        Unit: { Description: 'a "b" $c \\\\d' },
        Service: {
          Type: 'oneshot',
          RemainAfterExit: true,
          MemoryMax: '64M',
          Environment: { A: ' "x" $HOME \\\\ \\n', HOME: '/q' },
          ExecStart: [process.execPath, '-e', write, '--', ...words],
        },
      });
      assert.deepEqual(JSON.parse(await readFile('/tmp/words', 'utf8')), [words, ' "x" $HOME \\\\ \\n', '/q']);
      assert.equal(await show('words.service', 'Description', 'MemoryMax', 'ActiveState', 'UnitFileState'), 'Description=a "b" $c \\\\d\\nMemoryMax=67108864\\nActiveState=active\\nUnitFileState=transient');
    `,
  },
  {
    outcome:
      'service() waits for the start, or with noBlock only for the queue, and rejects for a program that failed and a name that is in use',
    login: RUNNER,
    scope: '--user',
    module: `
      const slow = (name, seconds, code) => ({ name, Service: { Type: 'oneshot', RemainAfterExit: true, ExecStart: ['/bin/sh', '-c', 'sleep ' + seconds + '; exit ' + code] } });
      await run.service(slow('queued.service', 60, 0), { noBlock: true, jobMode: 'fail' });
      assert.equal(await show('queued.service', 'ActiveState'), 'ActiveState=activating');
      await run.service(slow('done.service', 0.2, 0));
      assert.equal(await show('done.service', 'ActiveState'), 'ActiveState=active');
      await assert.rejects(run.service(slow('failed.service', 0, 3)), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.equal(error.program, 'systemd-run');
        assert.equal(error.exitCode, 1);
        assert.match(error.stderr, /Job for failed\\.service failed/);
        return true;
      });
      await assert.rejects(run.service(slow('done.service', 0, 0)), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.match(error.stderr, /was already loaded/);
        return true;
      });
    `,
  },
  {
    outcome:
      'systemd reads each hard text of a property as it reads the text of a unit file, and keeps it over a reload',
    login: ROOT,
    scope: '--system',
    module: `
      const hard = '/a "b\\' \\\\c:d$e;#%h%%';
      const Service = {
        SyslogIdentifier: hard,
        WorkingDirectory: hard,
        ReadWritePaths: [hard.replace('"', '').replace('\\\\', ''), '/z'],
        BindPaths: [{ source: '/a$b;#%h%%', destination: '/c%h' }],
        TemporaryFileSystem: [{ path: '/y%h', options: 'mode=0700' }],
        EnvironmentFile: [{ path: hard, ignoreMissing: true }],
        UnsetEnvironment: ['A=' + hard, 'B'],
        StandardInput: { data: [{ StandardInputText: hard }, { StandardInputData: Buffer.from('raw') }, { StandardInputText: ' x ' }] },
        LogFilterPatterns: ['a%z'],
        DelegateSubgroup: 'a%z',
        StateDirectory: ['a b%c\\'', { path: 'c:', symlink: 'd:\\\\' }],
        SystemCallFilter: { deny: ['@clock', { call: 'read', error: 'EPERM' }] },
        CapabilityBoundingSet: 'none',
        LimitNOFILE: { soft: 5, hard: 'infinity' },
        ExecStartPre: [{ command: ['/bin/echo', hard.replace('$', '')], ignoreFailure: true }],
        CPUQuota: '20%',
        RestartSec: 1.5,
        IPAddressAllow: ['10.0.0.0/8', '::1'],
        Delegate: ['cpu', 'io'],
      };
      const ExecStart = ['/bin/true', '$HOME', hard];
      const file = new systemd.ServiceFile({ name: 'file.service', manager: 'system', Service: { Type: 'simple', ExecStart, ...Service } });
      await writeFile('/run/systemd/system/file.service', file.text);
      await manager.reload();
      // The timer keeps the service in memory, and nothing starts it.
      await run.trigger({ Timer: { OnActiveSec: ['1h'] } }, { name: 'run.service', Service: { ExecStart, ...Service } });
      const names = [...Object.keys(Service), 'StandardInputData'].map((name) => ({ EnvironmentFile: 'EnvironmentFiles', LimitNOFILE: 'LimitNOFILESoft', RestartSec: 'RestartUSec', CPUQuota: 'CPUQuotaPerSecUSec', Delegate: 'DelegateControllers' })[name] ?? name);
      // systemd keeps the addresses in a set, and a reload can change the order in which it prints them.
      const values = async (name) => (await show(name, ...names)).replace(/^IPAddressAllow=(.*)$/m, (_, addresses) => 'IPAddressAllow=' + addresses.split(' ').sort().join(' '));
      const [read, wanted] = await Promise.all(['run.service', 'file.service'].map(values));
      assert.equal(read, wanted);
      for (const name of names) assert.match(read, new RegExp('^' + name + '=', 'm'));
      assert.match(read, /%h%%/);
      const program = await show('run.service', 'ExecStart');
      await manager.reload();
      assert.equal(await values('run.service'), wanted);
      assert.equal(await show('run.service', 'ExecStart'), program);
    `,
  },
  {
    outcome:
      'trigger() makes a timer, a path and a socket that start a new service or one that is there',
    login: RUNNER,
    scope: '--user',
    module: `
      const touch = (name) => ({ name: name + '.service', Service: { Type: 'oneshot', RemainAfterExit: true, ExecStart: ['/bin/touch', '/tmp/started-' + name] } });
      const started = (name) => waitFor(() => access('/tmp/started-' + name));
      await run.trigger({ Timer: { OnActiveSec: ['1s'], AccuracySec: '1us' } }, touch('timer'));
      assert.equal(await show('timer.timer', 'LoadState', 'AccuracyUSec'), 'LoadState=loaded\\nAccuracyUSec=1us');
      await started('timer');
      await run.trigger({ Path: { PathExists: ['/tmp/a "b'] } }, touch('path'), { noBlock: true });
      assert.equal(existsSync('/tmp/started-path'), false);
      await writeFile('/tmp/a "b', '');
      await started('path');
      await run.trigger({ Socket: { Listen: [{ ListenStream: '/tmp/run.sock' }, { ListenDatagram: '/tmp/run.datagram' }, { ListenStream: '/tmp/run.second' }] } }, { ...touch('socket'), Service: { Type: 'oneshot', StandardInput: 'null', ExecStart: ['/bin/touch', '/tmp/started-socket'] } });
      assert.equal(await show('socket.socket', 'Listen'), 'Listen=/tmp/run.sock (Stream)\\nListen=/tmp/run.datagram (Datagram)\\nListen=/tmp/run.second (Stream)');
      const client = connect('/tmp/run.sock');
      client.on('error', () => undefined);
      await started('socket');
      client.destroy();
      const folder = '/run/user/1001/systemd/user';
      await mkdir(folder, { recursive: true });
      await writeFile(folder + '/there.service', '[Service]\\nType=oneshot\\nExecStart=/bin/touch /tmp/started-there\\n');
      await manager.reload();
      await run.trigger({ Timer: { OnActiveSec: ['1s'], AccuracySec: '1us' } }, 'there.service');
      await started('there');
    `,
  },
  {
    outcome: 'trigger() makes a timer that has only the changes of the clock',
    login: RUNNER,
    scope: '--user',
    module: `
      await run.trigger({ Timer: { OnClockChange: true, OnTimezoneChange: true, RemainAfterElapse: false } }, { name: 'clock.service', Service: { ExecStart: ['/bin/true'] } });
      assert.equal(await show('clock.timer', 'OnClockChange', 'OnTimezoneChange', 'RemainAfterElapse', 'ActiveState'), 'OnClockChange=yes\\nOnTimezoneChange=yes\\nRemainAfterElapse=no\\nActiveState=active');
    `,
  },
  {
    outcome:
      'trigger() of a unit that is missing, masked or refused rejects with the class of its cause',
    login: ROOT,
    scope: '--system',
    module: `
      await symlink('/dev/null', '/run/systemd/system/masked.service');
      await writeFile('/run/systemd/system/refused.service', '[Service]\\nType=oneshot\\n');
      await manager.reload();
      for (const [name, type] of [['missing.service', systemd.UnitNotFoundError], ['masked.service', systemd.UnitMaskedError], ['refused.service', systemd.UnitRefusedError]])
        await assert.rejects(run.trigger({ Timer: { OnActiveSec: ['1h'] } }, name), (error) => {
          assert.ok(error instanceof type, error);
          assert.equal(error.program, 'systemd-run');
          if (name === 'refused.service') assert.match(error.loadError, /bad unit file setting/);
          return true;
        });
    `,
  },
  {
    outcome:
      'trigger() of a missing unit names it only when the job of the trigger failed, and not when the name of the trigger is in use',
    scope: '--user',
    login: RUNNER,
    module: `
      const folder = '/run/user/1001/systemd/user';
      await mkdir(folder, { recursive: true });
      await writeFile(folder + '/zed.timer', '[Timer]\\nOnActiveSec=1h\\n');
      await manager.reload();
      await assert.rejects(run.trigger({ Timer: { OnActiveSec: ['1h'] } }, 'zed.service'), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.match(error.stderr, /zed\\.timer was already loaded/);
        return true;
      });
      for (const trigger of [{ Path: { PathExists: ['/nope'] } }, { Socket: { Listen: [{ ListenStream: '/tmp/none.sock' }] } }])
        await assert.rejects(run.trigger(trigger, 'none.service'), { name: 'UnitNotFoundError', unit: 'none.service' });
    `,
  },
  {
    outcome:
      'a value that systemd refuses is in stderr, and not in the message or the stack',
    scope: '--user',
    login: RUNNER,
    module: `
      const refused = (Service) => ({ name: 'refused.service', Service: { ExecStart: ['/bin/true'], ...Service } });
      const calls = [
        () => run.service(refused({ MemoryMax: 'hunter2' })),
        () => run.trigger({ Timer: { OnActiveSec: ['1h'] } }, refused({ IPAddressAllow: ['hunter2'] })),
      ];
      for (const call of calls)
        await assert.rejects(call(), (error) => {
          assert.ok(error instanceof systemd.ProgramFailedError, error);
          assert.match(error.stderr, /hunter2/);
          assert.doesNotMatch(error.stack, /hunter2/);
          assert.equal(error.message, 'systemd-run exited with code 1. Its words are in stderr, and they can quote the values');
          return true;
        });
    `,
  },
  {
    outcome:
      'an error that is logged whole has no value of a setting and no word of the command, unless systemd quoted it in stderr',
    scope: '--user',
    login: RUNNER,
    module: `
      const { inspect } = await import('node:util');
      const failing = (name) => ({ name, Service: { Type: 'oneshot', Environment: { TOKEN: 'hunter2' }, ExecStart: ['/bin/false', 'hunter2'] } });
      await assert.rejects(run.service(failing('failing.service')), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.deepEqual(error.args.slice(-4), ['--unit=failing.service', '--property=Environment', '--property=Type', '--']);
        assert.doesNotMatch(inspect(error, { depth: Infinity, showHidden: true }), /hunter2/);
        return true;
      });
    `,
  },
  {
    outcome:
      'a signal that ends systemd-run: an ExitError that has nothing of the stderr, which can quote a value',
    scope: '--user',
    login: RUNNER,
    module: `
      const { inspect } = await import('node:util');
      await mkdir('/tmp/bin');
      await writeFile('/tmp/bin/systemd-run', '#!/bin/sh\\necho hunter2 >&2\\nkill -KILL $$\\n', { mode: 0o755 });
      const killed = new systemd.SystemdRun(['--user'], { ...options, env: { ...process.env, PATH: '/tmp/bin:' + process.env.PATH } });
      const service = { name: 'killed.service', Service: { ExecStart: ['/bin/true'] } };
      for (const call of [() => killed.service(service), () => killed.trigger({ Timer: { OnActiveSec: ['1h'] } }, service)])
        await assert.rejects(call(), (error) => {
          assert.ok(error instanceof ExitError, error);
          assert.deepEqual(error.end, { signal: 'SIGKILL' });
          assert.doesNotMatch(inspect(error, { depth: Infinity, showHidden: true }), /hunter2/);
          return true;
        });
    `,
  },
  {
    outcome:
      'a service whose condition does not hold counts as started, with exit code 0, and nothing ran',
    scope: '--user',
    login: RUNNER,
    module: `
      const never = (name) => ({ name, Unit: { ConditionPathExists: ['/nope'] }, Service: { ExecStart: ['/bin/sh', '-c', 'touch /tmp/ran; exit 9'] } });
      await run.service(never('started.service'));
      for (const ties of ['wait', 'pipes']) assert.equal((await tied(run.command(never(ties + '.service'), ties))).exitCode, 0);
      assert.equal(existsSync('/tmp/ran'), false);
    `,
  },
  {
    outcome:
      'with wait and pipes, a service outlives its command, and the state tells a signal from the exit code 255',
    scope: '--user',
    login: RUNNER,
    module: `
      for (const ties of ['wait', 'pipes']) {
        const service = new systemd.Service(manager, ties + '.service');
        const [program, ...args] = run.command({ name: service.name, Service: { ExecStart: ['/bin/sleep', '600'] } }, ties);
        const controller = new AbortController();
        const reason = new Error('enough');
        const left = assert.rejects(new Command(program, args, options).run({ signal: controller.signal }), (error) => error === reason);
        await waitForState(service, { subState: 'running' });
        controller.abort(reason);
        // With pipes, the command ends only when the service lets go of them.
        if (ties === 'wait') await left;
        assert.equal((await service.state()).activeState, 'active');
        await service.stop();
        await left;
        assert.equal((await service.state()).loadState, 'not-found');
        const killed = await tied(run.command({ name: service.name, Service: { ExecStart: ['/bin/sh', '-c', 'kill -KILL $$'] } }, ties));
        assert.equal(killed.exitCode, 255);
        assert.deepEqual((await service.state()).lastExit, { signal: 'SIGKILL' });
      }
    `,
  },
  {
    outcome:
      'command() gives the exit code of the program with each tie, and its streams with pipes and a scope',
    login: RUNNER,
    scope: '--user',
    module: `
      const service = (name, script) => ({ name, Service: { ExecStart: ['/bin/sh', '-c', script, '$HOME', '%h'] } });
      const waited = await tied(run.command(service('waited.service', 'echo hidden; exit 5'), 'wait'));
      assert.equal(waited.exitCode, 5);
      assert.doesNotMatch(waited.stdout, /hidden/);
      const piped = await tied(run.command(service('piped.service', 'cat; echo "$0 $1"; exit 6'), 'pipes'), 'in\\n');
      assert.equal(piped.exitCode, 6);
      assert.equal(piped.stdout, 'in\\n$HOME %h\\n');
      const terminal = await tied(run.command(service('terminal.service', 'test -t 0 && exit 7'), 'terminal'));
      assert.equal(terminal.exitCode, 7);
      const scoped = await tied(run.command({ name: 'scoped.scope', Unit: { Description: 'a b' }, Scope: { TasksMax: 50 }, run: ['/bin/sh', '-c', 'cat; cat /proc/self/cgroup; systemctl --user show -p TasksMax,Description scoped.scope; echo "$0"; exit 8', '$HOME'] }, 'scope'), 'in\\n');
      assert.equal(scoped.exitCode, 8);
      assert.match(scoped.stdout, /^in\\n0::.*\\/scoped\\.scope\\n/);
      assert.match(scoped.stdout, /^TasksMax=50$/m);
      assert.match(scoped.stdout, /^Description=a b$/m);
      assert.match(scoped.stdout, /^\\$HOME$/m);
    `,
  },
  {
    outcome: 'a user that the system manager refuses: PermissionDeniedError',
    login: RUNNER,
    scope: '--system',
    module: `
      await assert.rejects(run.service({ name: 'denied.service', Service: { ExecStart: ['/bin/true'] } }), { name: 'PermissionDeniedError' });
    `,
  },
  {
    outcome:
      'no user bus: ManagerUnavailableError, and no systemd-run on the PATH: SystemdUnavailableError',
    login: { User: 'runner', Env: [] },
    scope: '--user',
    module: `
      const service = { name: 'a.service', Service: { ExecStart: ['/bin/true'] } };
      for (const call of [() => run.service(service), () => run.trigger({ Timer: { OnActiveSec: ['1h'] } }, 'a.service')])
        await assert.rejects(call(), (error) => {
          assert.ok(error instanceof systemd.ManagerUnavailableError, error);
          assert.equal(error.program, 'systemd-run');
          assert.match(error.stderr, /^Failed to connect to user scope bus/);
          assert.match(error.message, /XDG_RUNTIME_DIR/);
          return true;
        });
      process.env.PATH = '/nowhere';
      await assert.rejects(run.service(service), { name: 'SystemdUnavailableError' });
    `,
  },
];

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    OUTCOMES.map((row) => ({ ...row, distribution })),
  ),
  ({ outcome, login, scope, module, distribution }) =>
    test(`${outcome}, on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);

      // Act and assert
      await runProgram(
        machine,
        login,
        `
          ${WAIT_FOR}
          import assert from 'node:assert/strict';
          import { existsSync } from 'node:fs';
          import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
          import { connect } from 'node:net';
          import { Command, ExitError } from '@zukhruf/process';
          import * as systemd from '@zukhruf/systemd';
          const options = { env: process.env, clock: globalThis };
          const run = new systemd.SystemdRun(['${scope}'], options);
          const manager = new systemd.Manager(['${scope}'], options);
          const show = async (unit, ...names) => {
            const lines = (await manager.systemctl(['show', '--property=' + names.join(','), '--', unit])).trimEnd().split('\\n');
            const place = (line) => names.indexOf(line.slice(0, line.indexOf('=')));
            return lines.toSorted((a, b) => place(a) - place(b)).join('\\n');
          };
          const tied = ([program, ...args], input = '') => new Command(program, args, options).run({ input });
          ${module}
        `,
      );
    }),
);

/** What systemd-run answers for a value of a key. */
type Row<V, S> = {
  /** The other keys that this one needs. */
  beside?: SomeKeys<S>;
  /** The start of the line in the file that systemd writes, when it is not the key. */
  keeps?: string;
} & (
  | { taken: V; only263?: never; says259?: never }
  /** systemd 259 refuses the key, with these words. */
  | { only263: V; says259: string; taken?: never }
);

/** Each key of a union of sections. */
type KeyOf<S> = S extends unknown ? keyof S : never;
type Value<S, K extends PropertyKey> = S extends {
  readonly [P in K]?: infer V;
}
  ? V
  : never;
type SomeKeys<S> = { [K in KeyOf<S>]?: Value<S, K> };
/** A row for each key that a section of a transient unit takes: without one of them the table does not compile. */
type Rows<S> = {
  [K in KeyOf<S> as [Value<S, K>] extends [never] ? never : K]: Row<
    Value<S, K>,
    S
  >;
};
/** `SystemdAnalyze.calendar()` of the machine makes the expression of the text. */
type WithCalendarText<S> = S extends unknown
  ? { [K in keyof S]: K extends 'OnCalendar' ? readonly [string] : S[K] }
  : never;
type SocketTrigger = NonNullable<TransientTrigger['Socket']>;

const A_SERVICE = { taken: ['b.service'] } as const;
/** A unit that is active: a scope needs it at once. */
const ACTIVE = { taken: ['basic.target'] } as const;
const FOLDER = { taken: ['/etc'] } as const;
const NO_FOLDER = { taken: [{ value: '/etc', not: true }] } as const;
const NO_NAME = { taken: [{ value: 'a', not: true }] } as const;
const NO_PAIR = { taken: [{ value: 'A=b', not: true }] } as const;
const ROOT_USER = { taken: ['root'] } as const;
const YES = { taken: true } as const;
const COMMAND = { taken: [['/bin/true']] } as const;
const DISK = { taken: '1G' } as const;
const COUNT = { taken: 50 } as const;
const MODE = { taken: 0o700 } as const;
const TIME = { taken: 5 } as const;

/** Each check holds, because a scope whose check does not hold is gone before its program can read the file. */
const UNIT_ROWS: Rows<Required<TransientScope>['Unit']> = {
  Description: { taken: 'words', keeps: 'Description=words' },
  Documentation: { taken: ['man:a(1)'] },
  Tags: { only263: ['a'], says259: 'Unknown assignment: Tags=' },
  SourcePath: { taken: '/etc/a' },
  Requires: ACTIVE,
  Requisite: ACTIVE,
  Wants: A_SERVICE,
  BindsTo: ACTIVE,
  Upholds: A_SERVICE,
  Conflicts: A_SERVICE,
  Before: A_SERVICE,
  After: A_SERVICE,
  OnSuccess: A_SERVICE,
  OnFailure: A_SERVICE,
  PropagatesReloadTo: A_SERVICE,
  ReloadPropagatedFrom: A_SERVICE,
  PropagatesStopTo: A_SERVICE,
  StopPropagatedFrom: A_SERVICE,
  PartOf: A_SERVICE,
  JoinsNamespaceOf: A_SERVICE,
  RequiresMountsFor: FOLDER,
  WantsMountsFor: FOLDER,
  // With `true`, the manager can stop a scope that no unit needs before its program reads the file.
  StopWhenUnneeded: { taken: false },
  RefuseManualStop: YES,
  AllowIsolate: YES,
  DefaultDependencies: { taken: false },
  OnFailureJobMode: { taken: 'fail' },
  IgnoreOnIsolate: YES,
  JobTimeoutSec: {
    only263: 50,
    says259: 'Cannot set property JobTimeoutUSec, or unknown property',
  },
  JobRunningTimeoutSec: COUNT,
  JobTimeoutAction: { taken: 'none' },
  JobTimeoutRebootArgument: { taken: 'a' },
  StartLimitIntervalSec: TIME,
  StartLimitBurst: TIME,
  StartLimitAction: { taken: 'none' },
  FailureAction: { taken: 'none' },
  SuccessAction: { taken: 'none' },
  FailureActionExitStatus: TIME,
  SuccessActionExitStatus: TIME,
  RebootArgument: { taken: 'a' },
  CollectMode: { taken: 'inactive-or-failed' },
  ConditionPathExists: FOLDER,
  ConditionPathExistsGlob: FOLDER,
  ConditionPathIsDirectory: FOLDER,
  ConditionPathIsSymbolicLink: { taken: ['/bin'] },
  ConditionPathIsMountPoint: { taken: ['/proc'] },
  ConditionPathIsReadWrite: FOLDER,
  ConditionPathIsEncrypted: NO_FOLDER,
  ConditionPathIsSocket: {
    only263: ['/run/systemd/notify'],
    says259: 'Unknown assignment: ConditionPathIsSocket=',
  },
  ConditionDirectoryNotEmpty: FOLDER,
  ConditionFileNotEmpty: { taken: ['/etc/passwd'] },
  ConditionFileIsExecutable: { taken: ['/bin/sh'] },
  ConditionNeedsUpdate: NO_FOLDER,
  ConditionFirstBoot: { taken: [false] },
  ConditionArchitecture: { taken: ['native'] },
  ConditionFirmware: NO_NAME,
  ConditionVirtualization: { taken: [true] },
  ConditionHost: NO_NAME,
  ConditionFraction: {
    only263: ['a 100%'],
    says259: 'Unknown assignment: ConditionFraction=',
  },
  ConditionKernelCommandLine: NO_NAME,
  ConditionVersion: { taken: ['>=1'] },
  ConditionCredential: NO_NAME,
  ConditionSecurity: NO_NAME,
  ConditionCapability: { taken: ['CAP_CHOWN'] },
  ConditionACPower: { taken: [true] },
  ConditionMemory: { taken: [{ is: '>', than: '1M' }] },
  ConditionCPUFeature: NO_NAME,
  ConditionCPUs: { taken: [{ is: '>=', than: 1 }] },
  ConditionEnvironment: NO_PAIR,
  ConditionUser: ROOT_USER,
  ConditionGroup: ROOT_USER,
  ConditionControlGroupController: { taken: ['cpu'] },
  ConditionOSRelease: NO_PAIR,
  ConditionMachineTag: {
    only263: [{ value: 'a', not: true }],
    says259: 'Unknown assignment: ConditionMachineTag=',
  },
  ConditionMemoryPressure: { taken: ['100%'] },
  ConditionCPUPressure: { taken: ['100%'] },
  ConditionIOPressure: { taken: ['100%'] },
  ConditionKernelModuleLoaded: NO_NAME,
  AssertPathExists: FOLDER,
  AssertPathExistsGlob: FOLDER,
  AssertPathIsDirectory: FOLDER,
  AssertPathIsSymbolicLink: { taken: ['/bin'] },
  AssertPathIsMountPoint: { taken: ['/proc'] },
  AssertPathIsReadWrite: FOLDER,
  AssertPathIsEncrypted: NO_FOLDER,
  AssertPathIsSocket: {
    only263: ['/run/systemd/notify'],
    says259: 'Unknown assignment: AssertPathIsSocket=',
  },
  AssertDirectoryNotEmpty: FOLDER,
  AssertFileNotEmpty: { taken: ['/etc/passwd'] },
  AssertFileIsExecutable: { taken: ['/bin/sh'] },
  AssertNeedsUpdate: NO_FOLDER,
  AssertFirstBoot: { taken: [false] },
  AssertArchitecture: { taken: ['native'] },
  AssertVirtualization: { taken: [true] },
  AssertHost: NO_NAME,
  AssertFraction: {
    only263: ['a 100%'],
    says259: 'Unknown assignment: AssertFraction=',
  },
  AssertKernelCommandLine: NO_NAME,
  AssertVersion: { taken: ['>=1'] },
  AssertCredential: NO_NAME,
  AssertSecurity: NO_NAME,
  AssertCapability: { taken: ['CAP_CHOWN'] },
  AssertACPower: { taken: [true] },
  AssertMemory: { taken: [{ is: '>', than: '1M' }] },
  AssertCPUFeature: NO_NAME,
  AssertCPUs: { taken: [{ is: '>=', than: 1 }] },
  AssertEnvironment: NO_PAIR,
  AssertUser: ROOT_USER,
  AssertGroup: ROOT_USER,
  AssertControlGroupController: { taken: ['cpu'] },
  AssertOSRelease: NO_PAIR,
  AssertMachineTag: {
    only263: [{ value: 'a', not: true }],
    says259: 'Unknown assignment: AssertMachineTag=',
  },
  AssertMemoryPressure: { taken: ['100%'] },
  AssertCPUPressure: { taken: ['100%'] },
  AssertIOPressure: { taken: ['100%'] },
  AssertKernelModuleLoaded: NO_NAME,
};

/** `trigger()` takes one key more than `service()`. */
const TRIGGERED_UNIT_ROWS: Rows<Required<TriggeredService>['Unit']> = {
  ...UNIT_ROWS,
  RefuseManualStart: YES,
};

const NULL_DEVICE = '/dev/null';
const SPEED = { taken: [{ device: NULL_DEVICE, value: '1M' }] } as const;
const OPERATIONS = { taken: [{ device: NULL_DEVICE, value: 1000 }] } as const;
const INTERRUPT = { taken: 'SIGINT' } as const;
const PROGRAMS = { taken: ['/sys/fs/bpf/a'] } as const;

const SCOPE_ROWS: Rows<Required<TransientScope>['Scope']> = {
  Slice: { taken: 'b.slice' },
  AllowedCPUs: { taken: ['0-1'] },
  StartupAllowedCPUs: { taken: ['0-1'] },
  AllowedMemoryNodes: { taken: [0] },
  StartupAllowedMemoryNodes: { taken: [0] },
  CPUSetPartition: {
    only263: 'member',
    says259: 'Unknown assignment: CPUSetPartition=',
  },
  CPUWeight: COUNT,
  StartupCPUWeight: COUNT,
  CPUQuota: { taken: '90%' },
  CPUQuotaPeriodSec: { taken: 0.05 },
  MemoryAccounting: YES,
  MemoryMin: { taken: '1M' },
  MemoryLow: { taken: '1M' },
  MemoryHigh: DISK,
  MemoryMax: DISK,
  MemorySwapMax: DISK,
  MemoryZSwapMax: DISK,
  MemoryZSwapWriteback: { taken: false },
  DeviceAllow: { taken: [{ device: NULL_DEVICE, access: 'rw' }] },
  DevicePolicy: { taken: 'closed' },
  IOAccounting: YES,
  IOWeight: COUNT,
  StartupIOWeight: COUNT,
  IODeviceWeight: { taken: [{ device: NULL_DEVICE, value: 50 }] },
  IOReadBandwidthMax: SPEED,
  IOWriteBandwidthMax: SPEED,
  IOReadIOPSMax: OPERATIONS,
  IOWriteIOPSMax: OPERATIONS,
  IODeviceLatencyTargetSec: { taken: [{ device: NULL_DEVICE, value: 1 }] },
  TasksAccounting: YES,
  TasksMax: { taken: 77 },
  DisableControllers: { taken: ['cpu'] },
  IPAccounting: YES,
  IPAddressAllow: { taken: ['10.0.0.0/8'] },
  IPAddressDeny: { taken: ['any'] },
  IPIngressFilterPath: PROGRAMS,
  IPEgressFilterPath: PROGRAMS,
  ManagedOOMPreference: { taken: 'avoid' },
  BPFProgram: { taken: [{ type: 'egress', path: '/sys/fs/bpf/a' }] },
  SocketBindAllow: { taken: [{ family: 'ipv4', protocol: 'tcp', ports: 80 }] },
  SocketBindDeny: { taken: ['any'] },
  MemoryPressureWatch: { taken: 'skip' },
  CPUPressureWatch: {
    only263: 'skip',
    says259: 'Unknown assignment: CPUPressureWatch=',
  },
  IOPressureWatch: {
    only263: 'skip',
    says259: 'Unknown assignment: IOPressureWatch=',
  },
  NFTSet: {
    taken: [{ source: 'cgroup', family: 'inet', table: 't', set: 's' }],
  },
  CoredumpReceive: YES,
  BindNetworkInterface: {
    only263: 'eth0',
    says259: 'Unknown assignment: BindNetworkInterface=',
  },
  ManagedOOMSwap: { taken: 'kill' },
  ManagedOOMMemoryPressure: { taken: 'kill' },
  ManagedOOMMemoryPressureLimit: { taken: '50%' },
  ManagedOOMMemoryPressureDurationSec: TIME,
  OOMRules: { only263: ['a'], says259: 'Unknown assignment: OOMRules=' },
  Delegate: YES,
  DelegateSubgroup: { taken: 'a', beside: { Delegate: true } },
  SendSIGKILL: { taken: false },
  SendSIGHUP: YES,
  KillMode: { taken: 'mixed' },
  KillSignal: INTERRUPT,
  RestartKillSignal: INTERRUPT,
  FinalKillSignal: INTERRUPT,
  WatchdogSignal: INTERRUPT,
  RuntimeMaxSec: { taken: 500 },
  RuntimeRandomizedExtraSec: TIME,
  OOMPolicy: { taken: 'continue' },
};

const FILE = { taken: '/etc/a' } as const;
const DIRECTORY = { taken: ['a'] } as const;
const ABORT = { taken: 'abort' } as const;
const NOTHING = { taken: 'null' } as const;
const ANY = { taken: 'any' } as const;
const POLICY = { taken: 'root=verity' } as const;
const LIMIT = { taken: 500 } as const;
const SIGNALS = { taken: ['SIGINT'] } as const;

const SERVICE_ROWS: Rows<TriggeredService['Service']> = {
  ...SCOPE_ROWS,
  RestrictNetworkInterfaces: { taken: ['eth0'] },
  Type: { taken: 'exec' },
  ExecStart: { taken: ['/bin/false'], keeps: 'ExecStart=:"/bin/false"' },
  PIDFile: { taken: '/run/a.pid' },
  ExecCondition: COMMAND,
  ExecStartPre: COMMAND,
  ExecStartPost: COMMAND,
  ExecReload: COMMAND,
  ExecReloadPost: COMMAND,
  ExecStop: COMMAND,
  ExecStopPost: COMMAND,
  RestartSec: TIME,
  RestartSteps: TIME,
  RestartMaxDelaySec: COUNT,
  RestartRandomizedDelaySec: {
    only263: 1,
    says259: 'Unknown assignment: RestartRandomizedDelaySec=',
  },
  TimeoutSec: { taken: 5, keeps: 'TimeoutStartSec=5s' },
  TimeoutStartSec: TIME,
  TimeoutStopSec: TIME,
  TimeoutAbortSec: TIME,
  TimeoutStartFailureMode: ABORT,
  TimeoutStopFailureMode: ABORT,
  WatchdogSec: COUNT,
  ExitType: { taken: 'cgroup' },
  Restart: { taken: 'on-failure' },
  RestartMode: { taken: 'direct' },
  RootDirectoryStartOnly: YES,
  RemainAfterExit: YES,
  RestartPreventExitStatus: SIGNALS,
  RestartForceExitStatus: SIGNALS,
  SuccessExitStatus: SIGNALS,
  BusName: { taken: 'a.b' },
  FileDescriptorStoreMax: TIME,
  FileDescriptorStorePreserve: YES,
  NotifyAccess: { taken: 'all' },
  USBFunctionDescriptors: FILE,
  USBFunctionStrings: FILE,
  OpenFile: { taken: [{ path: '/etc/passwd' }] },
  RefreshOnReload: {
    only263: true,
    says259: 'Unknown assignment: RefreshOnReload=',
  },
  LUOSession: { only263: ['a'], says259: 'Unknown assignment: LUOSession=' },
  ReloadSignal: { taken: 'SIGUSR1', beside: { Type: 'notify-reload' } },
  GuessMainPID: { taken: false, beside: { Type: 'forking' } },
  WorkingDirectory: { taken: '/tmp' },
  RootDirectory: { taken: '/tmp' },
  RootImage: FILE,
  RootImagePolicy: POLICY,
  RootHash: { taken: '00112233445566778899aabbccddeeff' },
  RootHashSignature: FILE,
  RootVerity: FILE,
  RootMStack: { only263: '/etc/a', says259: 'Unknown assignment: RootMStack=' },
  RootEphemeral: YES,
  ExtensionDirectories: FOLDER,
  ExtensionImagePolicy: POLICY,
  MountImagePolicy: POLICY,
  User: { taken: 'root' },
  Group: { taken: 'root' },
  SupplementaryGroups: ROOT_USER,
  SetLoginEnvironment: YES,
  DynamicUser: YES,
  PAMName: { taken: 'login' },
  Nice: TIME,
  OOMScoreAdjust: COUNT,
  CoredumpFilter: { taken: ['private-anonymous'] },
  IOSchedulingClass: { taken: 'idle' },
  IOSchedulingPriority: TIME,
  CPUSchedulingPolicy: { taken: 'batch' },
  CPUSchedulingPriority: TIME,
  CPUSchedulingResetOnFork: YES,
  CPUAffinity: { taken: [0] },
  // systemd does not write the policy, and `preferred` is what it reads from the mask.
  NUMAPolicy: {
    taken: 'preferred',
    beside: { NUMAMask: [0] },
    keeps: 'NUMAMask=0',
  },
  NUMAMask: { taken: [0] },
  UMask: { taken: 0o77 },
  Environment: { taken: { A: 'b' } },
  EnvironmentFile: { taken: ['/etc/a'] },
  PassEnvironment: { taken: ['A'] },
  UnsetEnvironment: { taken: ['A'] },
  StandardInput: NOTHING,
  StandardOutput: NOTHING,
  StandardError: NOTHING,
  TTYPath: { taken: '/dev/tty9' },
  TTYReset: YES,
  TTYVHangup: YES,
  TTYVTDisallocate: YES,
  TTYRows: COUNT,
  TTYColumns: COUNT,
  SyslogIdentifier: { taken: 'a' },
  SyslogFacility: { taken: 'user' },
  SyslogLevel: { taken: 'debug' },
  SyslogLevelPrefix: { taken: false },
  LogLevelMax: { taken: 'debug' },
  LogRateLimitIntervalSec: TIME,
  LogRateLimitBurst: TIME,
  LogExtraFields: { taken: { A: 'b' } },
  LogFilterPatterns: DIRECTORY,
  LogNamespace: { taken: 'a' },
  SecureBits: { taken: ['noroot'] },
  CapabilityBoundingSet: { taken: ['CAP_CHOWN'] },
  AmbientCapabilities: { taken: ['CAP_CHOWN'] },
  TimerSlackNSec: { taken: 1 },
  NoNewPrivileges: YES,
  KeyringMode: { taken: 'private' },
  PrivateBPF: YES,
  BPFDelegateCommands: ANY,
  BPFDelegateMaps: ANY,
  BPFDelegatePrograms: ANY,
  BPFDelegateAttachments: ANY,
  SystemCallFilter: { taken: ['@system-service'] },
  SystemCallArchitectures: { taken: ['native'] },
  SystemCallErrorNumber: { taken: 'EPERM' },
  SystemCallLog: { taken: ['@clock'] },
  MemoryDenyWriteExecute: YES,
  RestrictNamespaces: { taken: ['net'] },
  RestrictRealtime: YES,
  RestrictSUIDSGID: YES,
  RestrictAddressFamilies: { taken: ['AF_INET'] },
  RestrictFileSystems: { taken: ['ext4'] },
  LockPersonality: YES,
  DelegateNamespaces: { taken: ['net'] },
  IOUringFilter: {
    only263: ['nop'],
    says259: 'Unknown assignment: IOUringFilter=',
  },
  LimitCPU: LIMIT,
  LimitFSIZE: DISK,
  LimitDATA: DISK,
  LimitSTACK: { taken: '1M' },
  LimitCORE: DISK,
  LimitRSS: DISK,
  LimitNOFILE: LIMIT,
  LimitAS: DISK,
  LimitNPROC: LIMIT,
  LimitMEMLOCK: { taken: '1M' },
  LimitLOCKS: LIMIT,
  LimitSIGPENDING: LIMIT,
  LimitMSGQUEUE: { taken: '1M' },
  LimitNICE: TIME,
  LimitRTPRIO: TIME,
  LimitRTTIME: TIME,
  ReadWritePaths: FOLDER,
  ReadOnlyPaths: FOLDER,
  InaccessiblePaths: FOLDER,
  ExecPaths: FOLDER,
  NoExecPaths: FOLDER,
  ExecSearchPath: FOLDER,
  BindPaths: FOLDER,
  BindReadOnlyPaths: FOLDER,
  TemporaryFileSystem: FOLDER,
  BindLogSockets: YES,
  PrivateTmp: { taken: 'disconnected' },
  PrivateDevices: YES,
  PrivateNetwork: YES,
  PrivateUsers: { taken: 'self' },
  PrivateMounts: YES,
  PrivateIPC: YES,
  PrivatePIDs: YES,
  ProtectKernelTunables: YES,
  ProtectKernelModules: YES,
  ProtectKernelLogs: YES,
  ProtectClock: YES,
  ProtectControlGroups: YES,
  ProtectHostname: YES,
  ProtectSystem: { taken: 'strict' },
  ProtectHome: { taken: 'tmpfs' },
  ProtectProc: { taken: 'invisible' },
  ProcSubset: { taken: 'pid' },
  NetworkNamespacePath: FILE,
  IPCNamespacePath: FILE,
  UserNamespacePath: FILE,
  MountFlags: { taken: 'slave' },
  MountAPIVFS: YES,
  Personality: { taken: 'x86-64' },
  RuntimeDirectoryPreserve: { taken: 'restart' },
  RuntimeDirectoryMode: MODE,
  RuntimeDirectory: DIRECTORY,
  StateDirectoryMode: MODE,
  StateDirectoryAccounting: YES,
  StateDirectoryQuota: DISK,
  StateDirectory: DIRECTORY,
  CacheDirectoryMode: MODE,
  CacheDirectoryAccounting: YES,
  CacheDirectoryQuota: DISK,
  CacheDirectory: DIRECTORY,
  LogsDirectoryMode: MODE,
  LogsDirectoryAccounting: YES,
  LogsDirectoryQuota: DISK,
  LogsDirectory: DIRECTORY,
  ConfigurationDirectoryMode: MODE,
  ConfigurationDirectory: DIRECTORY,
  SetCredential: { taken: { a: 'b' } },
  LoadCredential: DIRECTORY,
  LoadCredentialEncrypted: DIRECTORY,
  ImportCredential: DIRECTORY,
  RemoveIPC: YES,
  IgnoreSIGPIPE: { taken: false },
  UtmpIdentifier: { taken: 'a' },
  UtmpMode: { taken: 'user' },
  SELinuxContext: { taken: 'a' },
  AppArmorProfile: { taken: 'a' },
  SmackProcessLabel: { taken: 'a' },
  MemoryKSM: YES,
  MemoryTHP: {
    only263: 'madvise',
    says259: 'Unknown assignment: MemoryTHP=',
  },
};

const HOURS = { taken: ['2h'] } as const;
const YEARLY = { OnCalendar: ['yearly'] } as const;

const TIMER_ROWS: Rows<
  WithCalendarText<NonNullable<TransientTrigger['Timer']>>
> = {
  OnActiveSec: { taken: ['2h'], keeps: 'OnActiveSec=2h' },
  OnBootSec: HOURS,
  OnStartupSec: HOURS,
  OnUnitActiveSec: HOURS,
  OnUnitInactiveSec: HOURS,
  OnCalendar: { taken: YEARLY.OnCalendar },
  OnClockChange: YES,
  OnTimezoneChange: YES,
  Persistent: { taken: true, beside: YEARLY },
  DeferReactivation: { taken: true, beside: YEARLY },
  RandomizedOffsetSec: { taken: 5, beside: YEARLY },
  FixedRandomDelay: { taken: true, beside: { RandomizedDelaySec: 5 } },
  RandomizedDelaySec: TIME,
  AccuracySec: TIME,
  WakeSystem: YES,
  // systemd-run asks for `no` by itself.
  RemainAfterElapse: { taken: true, keeps: 'RemainAfterElapse=yes' },
};

const NOWHERE = { taken: ['/nowhere'] } as const;

const PATH_ROWS: Rows<NonNullable<TransientTrigger['Path']>> = {
  PathExists: NOWHERE,
  PathExistsGlob: NOWHERE,
  PathChanged: { taken: ['/changed'], keeps: 'PathChanged=/changed' },
  PathModified: NOWHERE,
  DirectoryNotEmpty: NOWHERE,
  MakeDirectory: YES,
  DirectoryMode: { taken: 0o700, beside: { MakeDirectory: true } },
  TriggerLimitIntervalSec: TIME,
  TriggerLimitBurst: TIME,
};

const LISTEN_ROWS: Rows<SocketTrigger['Listen'][number]> = {
  ListenStream: { taken: '/run/a' },
  ListenDatagram: { taken: '/run/a' },
  ListenSequentialPacket: { taken: '/run/a' },
  ListenFIFO: { taken: '/run/a' },
  ListenNetlink: { taken: 'kobject-uevent 1' },
  ListenSpecial: { taken: NULL_DEVICE },
  ListenMessageQueue: { taken: '/a' },
  ListenUSBFunction: { taken: '/etc' },
};

const QUEUE = [{ ListenMessageQueue: '/a' }] as const;
const ATTRIBUTE = { 'user.a': 'b' } as const;

const SOCKET_ROWS: Rows<SocketTrigger> = {
  Listen: { taken: [{ ListenStream: '/run/b' }], keeps: 'ListenStream=/run/b' },
  ExecStartPre: COMMAND,
  ExecStartPost: COMMAND,
  ExecStopPost: COMMAND,
  TimeoutSec: TIME,
  SocketProtocol: {
    taken: 'mptcp',
    beside: { Listen: [{ ListenStream: '127.0.0.1:4001' }] },
  },
  BindIPv6Only: { taken: 'both' },
  Backlog: TIME,
  BindToDevice: { taken: 'lo' },
  SocketUser: { taken: 'root' },
  SocketGroup: { taken: 'root' },
  SocketMode: MODE,
  DirectoryMode: MODE,
  Accept: { taken: false },
  FlushPending: YES,
  Writable: {
    taken: true,
    beside: { Listen: [{ ListenSpecial: NULL_DEVICE }] },
  },
  KeepAlive: YES,
  KeepAliveTimeSec: TIME,
  KeepAliveIntervalSec: TIME,
  KeepAliveProbes: TIME,
  DeferAcceptSec: TIME,
  NoDelay: YES,
  Priority: TIME,
  ReceiveBuffer: { taken: '1M' },
  SendBuffer: { taken: '1M' },
  IPTOS: { taken: 'low-delay' },
  IPTTL: TIME,
  Mark: TIME,
  PipeSize: { taken: '1M', beside: { Listen: [{ ListenFIFO: '/run/a' }] } },
  FreeBind: YES,
  Transparent: YES,
  Broadcast: YES,
  PassCredentials: YES,
  PassSecurity: YES,
  PassPacketInfo: YES,
  Timestamping: { taken: 'us' },
  TCPCongestion: { taken: 'cubic' },
  ReusePort: YES,
  MessageQueueMaxMessages: {
    taken: 5,
    beside: { Listen: QUEUE, MessageQueueMessageSize: 50 },
  },
  MessageQueueMessageSize: {
    taken: 50,
    beside: { Listen: QUEUE, MessageQueueMaxMessages: 5 },
  },
  RemoveOnStop: YES,
  Symlinks: { taken: ['/run/link'] },
  FileDescriptorName: { taken: 'a' },
  PassFileDescriptorsToExec: YES,
  TriggerLimitIntervalSec: TIME,
  TriggerLimitBurst: TIME,
  PollLimitIntervalSec: TIME,
  PollLimitBurst: TIME,
  DeferTrigger: YES,
  DeferTriggerMaxSec: { taken: 5, beside: { DeferTrigger: true } },
  XAttrEntryPoint: {
    only263: ATTRIBUTE,
    says259: 'Unknown assignment: XAttrEntryPoint=',
  },
  XAttrListen: {
    only263: ATTRIBUTE,
    says259: 'Unknown assignment: XAttrListen=',
  },
  SmackLabel: { taken: 'a' },
  SmackLabelIPOut: { taken: 'a' },
  SELinuxContextFromNet: YES,
};

/** One call for each key of a section: what it gives, and what systemd answers. */
function cases(
  section: string,
  rows: Readonly<Record<string, Row<unknown, object>>>,
  { release }: Distribution,
) {
  return Object.entries(rows).map(
    ([
      key,
      { beside, keeps = `${key}=`, taken, only263 = taken, says259 },
    ]) => ({
      key,
      definition: { [section]: { ...beside, [key]: only263 } },
      keeps,
      refusal: release === 259 ? says259 : undefined,
    }),
  );
}

// `ask` makes a unit named `id` and gives the text of the file that systemd wrote for it. With `noBlock`, a socket that a container cannot open is no error. Nothing starts the service of a trigger.
void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    [
      {
        unit: 'service',
        ask: `async (id, { Unit, Service }) => {
          await run.trigger({ Timer: { OnActiveSec: ['1h'] } }, { name: id + '.service', Unit, Service: { ExecStart: ['/bin/true'], ...Service } }, { noBlock: true });
          return readFile(folder + id + '.service', 'utf8');
        }`,
        rows: [
          ...cases('Unit', TRIGGERED_UNIT_ROWS, distribution),
          ...cases('Service', SERVICE_ROWS, distribution),
        ],
      },
      {
        unit: 'scope',
        // The scope and its file are gone when the program ends, so the program reads the file.
        ask: `async (id, definition) => {
          const [program, ...args] = run.command({ name: id + '.scope', run: ['/bin/cat', folder + id + '.scope'], ...definition }, 'scope');
          const { exitCode, stdout, stderr } = await new Command(program, args, options).run();
          if (exitCode !== 0) throw Object.assign(new Error('The command failed'), { stderr });
          return stdout;
        }`,
        rows: [
          ...cases('Unit', UNIT_ROWS, distribution),
          ...cases('Scope', SCOPE_ROWS, distribution),
        ],
      },
      {
        unit: 'timer',
        ask: `async (id, { Timer: { OnCalendar = [], ...keys } }) => {
          const expressions = await Promise.all(OnCalendar.map((text) => new systemd.SystemdAnalyze(options).calendar(text)));
          await run.trigger({ Timer: { OnActiveSec: ['1h'], ...keys, ...(expressions.length > 0 && { OnCalendar: expressions }) } }, started(id), { noBlock: true });
          return readFile(folder + id + '.timer', 'utf8');
        }`,
        rows: cases('Timer', TIMER_ROWS, distribution),
      },
      {
        unit: 'path',
        ask: `async (id, { Path }) => {
          await run.trigger({ Path: { PathChanged: ['/nowhere'], ...Path } }, started(id), { noBlock: true });
          return readFile(folder + id + '.path', 'utf8');
        }`,
        rows: cases('Path', PATH_ROWS, distribution),
      },
      {
        unit: 'socket',
        ask: `async (id, { Socket, Line = { ListenStream: '/run/' + id } }) => {
          await run.trigger({ Socket: { Listen: [Line], ...Socket } }, started(id), { noBlock: true });
          return readFile(folder + id + '.socket', 'utf8');
        }`,
        rows: [
          ...cases('Socket', SOCKET_ROWS, distribution),
          ...cases('Line', LISTEN_ROWS, distribution),
        ],
      },
    ].map((row) => ({ ...row, distribution })),
  ),
  ({ unit, ask, rows, distribution }) =>
    test(`systemd-run takes each key that the type of a transient ${unit} has, on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);

      // Act and assert
      await runProgram(
        machine,
        ROOT,
        `
          import assert from 'node:assert/strict';
          import { readFile } from 'node:fs/promises';
          import { Command } from '@zukhruf/process';
          import * as systemd from '@zukhruf/systemd';
          const options = { env: process.env, clock: globalThis };
          const run = new systemd.SystemdRun(['--system'], options);
          const folder = '/run/systemd/transient/';
          const started = (id) => ({ name: id + '.service', Service: { ExecStart: ['/bin/true'] } });
          const ask = ${ask};
          const wrong = [];
          const queue = ${JSON.stringify(rows)}.entries();
          const askAll = async () => {
            for (const [index, { key, definition, keeps, refusal }] of queue) {
              const [{ value: file, reason: error }] = await Promise.allSettled([ask('a' + index, definition)]);
              const right = refusal === undefined
                ? file?.split('\\n').some((line) => line.startsWith(keeps))
                : error?.stderr?.includes(refusal);
              if (right !== true) wrong.push({ key, file, error: error?.stderr ?? error });
            }
          };
          await Promise.all(Array.from({ length: 8 }, askAll));
          assert.deepEqual(wrong, []);
        `,
      );
    }),
);

void test('command() gives the options of the manager, the tie, the unit and its keys, and then the program', () => {
  const run = new SystemdRun(['--user'], OPTIONS);
  const service = {
    name: 'a.service',
    Unit: { Description: 'b c' },
    Service: { ExecStart: ['/bin/x', '--wait', '%h $A'], MemoryMax: '1G' },
  } as const;

  const [wait, pipes, terminal, scope] = [
    run.command(service, 'wait'),
    run.command(service, 'pipes'),
    run.command(service, 'terminal'),
    run.command({ name: 'a.scope', run: ['/bin/x'] }, 'scope'),
  ];

  const start = [
    'systemd-run',
    '--user',
    '--no-ask-password',
    '--no-pager',
    '--expand-environment=no',
  ];
  const rest = [
    '--unit=a.service',
    '--property=Description=b c',
    '--property=MemoryMax=1G',
    '--',
    '/bin/x',
    '--wait',
    '%h $A',
  ];
  assert.deepEqual(wait, [...start, '--wait', ...rest]);
  assert.deepEqual(pipes, [...start, '--pipe', ...rest]);
  assert.deepEqual(terminal, [...start, '--pty', ...rest]);
  assert.deepEqual(scope, [
    ...start,
    '--scope',
    '--unit=a.scope',
    '--',
    '/bin/x',
  ]);
});

interface Misread {
  what: string;
  Service: TransientService['Service'];
  key: string;
}
const MISREAD: Misread[] = [
  {
    what: 'a ":" in the configuration folder',
    Service: { ExecStart: ['/bin/x'], ConfigurationDirectory: ['secret:b'] },
    key: 'ConfigurationDirectory of [Service]',
  },
  {
    what: 'a configuration folder that is read-only',
    Service: {
      ExecStart: ['/bin/x'],
      ConfigurationDirectory: [{ path: 'secret', readOnly: true }],
    },
    key: 'ConfigurationDirectory of [Service]',
  },
  {
    what: 'a space in a device',
    Service: {
      ExecStart: ['/bin/x'],
      IODeviceLatencyTargetSec: [{ device: '/dev/secret 1min', value: 1 }],
    },
    key: 'IODeviceLatencyTargetSec of [Service]',
  },
  {
    what: 'a path that ends at its space after a reload of the manager',
    Service: { ExecStart: ['/bin/x'], BindPaths: ['/secret a'] },
    key: 'BindPaths of [Service]',
  },
];

void test.each(MISREAD, ({ what, Service, key }) =>
  test(`${what} is a RangeError that names ${key} and not the value`, () => {
    const run = new SystemdRun(['--user'], OPTIONS);

    const call = () => run.command({ name: 'a.service', Service }, 'wait');

    assert.throws(call, (error) => {
      assert.ok(error instanceof RangeError);
      assert.ok(error.message.startsWith(`${key}: systemd`), error.message);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }),
);

/** A value for each key that a reload loses: without one of them the table does not compile. */
const UNREAD_VALUES: Required<
  Pick<ExecKeys & SystemExecKeys & ResourceControlKeys, UnreadKey>
> = {
  SetCredentialEncrypted: { secret: new Uint8Array([1]) },
  CPUPressureThresholdSec: 1,
  IOPressureThresholdSec: 1,
  MemoryPressureThresholdSec: 1,
  ExtensionImages: ['/secret'],
  MountImages: [{ source: '/secret', destination: '/x' }],
  RootImageOptions: { root: 'secret' },
};

const HIDDEN: { key: string; hidden: object }[] = [
  ...Object.entries(UNREAD_VALUES).map(([key, value]) => ({
    key,
    hidden: { [key]: value },
  })),
  { key: 'NUMAPolicy', hidden: { NUMAPolicy: 'bind', NUMAMask: [0] } },
];

void test.each(HIDDEN, ({ key, hidden }) =>
  test(`${key} in a value of a wider type is a RangeError that names the key and not the value`, async () => {
    const run = new SystemdRun(['--user'], OPTIONS);
    const service = {
      name: 'a.service',
      Service: { ExecStart: ['/bin/x'], ...hidden },
    } as const;
    const refused = (section: string) => (error: unknown) => {
      assert.ok(error instanceof RangeError);
      assert.ok(
        error.message.startsWith(`${key} of [${section}]: systemd keeps`),
        error.message,
      );
      assert.doesNotMatch(error.message, /secret|bind/);
      return true;
    };

    const start = run.service(service);
    const command = () =>
      run.command({ name: 'a.scope', Scope: hidden, run: ['/bin/x'] }, 'scope');

    await assert.rejects(start, refused('Service'));
    assert.throws(command, refused('Scope'));
  }),
);

void test('a NUMAPolicy of `preferred` with no NUMAMask, in a value of a wider type, is a RangeError', async () => {
  const run = new SystemdRun(['--user'], OPTIONS);
  const hidden: object = { NUMAPolicy: 'preferred' };

  const start = run.service({
    name: 'a.service',
    Service: { ExecStart: ['/bin/x'], ...hidden },
  });

  await assert.rejects(start, (error) => {
    assert.ok(error instanceof RangeError);
    assert.match(error.message, /^NUMAPolicy of \[Service\]: systemd keeps/);
    return true;
  });
});

void test('each "%" arrives as it is written', () => {
  const run = new SystemdRun(['--user'], OPTIONS);

  const command = run.command(
    {
      name: 'a.service',
      Unit: { Description: '100% %h' },
      Service: {
        ExecStart: ['/bin/x'],
        CPUQuota: '20%',
        LogFilterPatterns: ['a%b'],
        SetCredential: { id: 'a%b' },
        TemporaryFileSystem: [{ path: '/x%h', options: 'mode=0700' }],
      },
    },
    'wait',
  );

  assert.deepEqual(
    command.filter((word) => word.startsWith('--property=')),
    [
      '--property=Description=100% %h',
      '--property=CPUQuota=20%',
      '--property=LogFilterPatterns=a%b',
      '--property=SetCredential=id:a%b',
      '--property=TemporaryFileSystem=/x%h:mode=0700',
    ],
  );
});

void test('the lines of the input are options in their order', () => {
  const run = new SystemdRun(['--user'], OPTIONS);

  const command = run.command(
    {
      name: 'a.service',
      Service: {
        ExecStart: ['/bin/cat'],
        StandardInput: {
          data: [
            { StandardInputText: 'a' },
            { StandardInputData: new Uint8Array([100]) },
            { StandardInputText: 'b' },
          ],
        },
      },
    },
    'wait',
  );

  assert.deepEqual(
    command.filter((word) => word.startsWith('--property=')),
    [
      '--property=StandardInput=data',
      '--property=StandardInputText=a',
      '--property=StandardInputData=ZA==',
      '--property=StandardInputText=b',
    ],
  );
});

void test('a name that systemd-run would change is a RangeError', async () => {
  const run = new SystemdRun(['--user'], OPTIONS);
  const service: TransientService = {
    name: 'a b.service',
    Service: { ExecStart: ['/bin/x'] },
  };

  assert.throws(() => run.command(service, 'wait'), RangeError);
  assert.throws(
    () => run.command({ name: 'a b.scope', run: ['/bin/x'] }, 'scope'),
    RangeError,
  );
  await assert.rejects(run.service(service), RangeError);
  await assert.rejects(
    run.trigger({ Timer: { OnActiveSec: ['1h'] } }, 'a b.service'),
    RangeError,
  );
});

void test('a word of the program with a NUL is a RangeError that does not hold it', () => {
  const run = new SystemdRun(['--user'], OPTIONS);

  const calls = [
    () =>
      run.command(
        { name: 'a.service', Service: { ExecStart: ['/bin/x', 'secret\0'] } },
        'wait',
      ),
    () =>
      run.command(
        { name: 'a.scope', run: ['/bin/x', 'secret\ud800'] },
        'scope',
      ),
  ];

  for (const call of calls)
    assert.throws(call, (error) => {
      assert.ok(error instanceof RangeError);
      assert.match(error.message, /^A word of the program of a\.\w+ has a NUL/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
});

void test('a socket key that systemd ignores is a RangeError', async () => {
  const run = new SystemdRun(['--user'], OPTIONS);

  const call = run.trigger(
    { Socket: { Listen: [{ ListenStream: '/run/x' }], Writable: true } },
    'a.service',
  );

  await assert.rejects(call, {
    name: 'RangeError',
    message: /^Writable of \[Socket\]/,
  });
});

void test('what systemd-run refuses does not compile', () => {
  const service = {
    name: 'a.service',
    Service: { ExecStart: ['/bin/x'] },
  } as const;
  const scope = { name: 'a.scope', run: ['/bin/x'] } as const;
  const withInput = {
    name: 'a.service',
    Service: {
      ExecStart: ['/bin/x'],
      StandardInput: { data: [{ StandardInputText: 'a' }] },
    },
  } as const;
  const onTerminal = {
    name: 'a.service',
    Service: { ExecStart: ['/bin/x'], TTYPath: '/dev/tty9' },
  } as const;
  const host = new SystemdRun(['--system', '--host=root@a'], OPTIONS);
  const capsule = new SystemdRun(['--capsule=a'], OPTIONS);
  const machine = new SystemdRun(['--user', '--machine=a@.host'], OPTIONS);
  const own = new SystemdRun(['--user'], OPTIONS);

  const compiles = () => [
    host.command(service, 'wait'),
    capsule.command(service, 'pipes'),
    machine.command(service, 'terminal'),
    // @ts-expect-error "only supported when connecting to the local system or containers"
    host.command(service, 'pipes'),
    // @ts-expect-error "only supported when connecting to the local system or containers"
    host.command(service, 'terminal'),
    // @ts-expect-error "Scope execution is not supported on remote systems."
    host.command(scope, 'scope'),
    // @ts-expect-error The manager of a capsule cannot take a process from outside.
    capsule.command(scope, 'scope'),
    // @ts-expect-error The manager of another user cannot take this process.
    machine.command(scope, 'scope'),
    // @ts-expect-error The tie "scope" is for a scope.
    own.command(service, 'scope'),
    // @ts-expect-error A scope takes no other tie.
    own.command(scope, 'wait'),
    // @ts-expect-error `--pipe` replaces the input of the service.
    own.command(withInput, 'pipes'),
    // @ts-expect-error `--pty` replaces the input of the service.
    own.command(withInput, 'terminal'),
    own.command(withInput, 'wait'),
    own.command(onTerminal, 'pipes'),
    // @ts-expect-error `--pty` replaces the terminal of the service.
    own.command(onTerminal, 'terminal'),
    // @ts-expect-error "--job-mode=triggering is only valid for stop."
    own.service(service, { jobMode: 'triggering' }),
    own.trigger({ Path: { PathExists: ['/x'] } }, service, {
      // @ts-expect-error "--job-mode=triggering is only valid for stop."
      jobMode: 'triggering',
    }),
    // @ts-expect-error systemd expands no specifier in a property.
    own.service({ ...service, Unit: { Description: specified`%n` } }),
    own.service({
      ...service,
      // @ts-expect-error A specifier inside of a value is none either.
      Service: { ...service.Service, Environment: { HOME: specified`%h` } },
    }),
    // @ts-expect-error systemd expands no specifier in a property.
    own.trigger({ Path: { PathExists: [specified`%t/x`] } }, service),
    own.trigger(
      // @ts-expect-error systemd expands no specifier in a property.
      { Socket: { Listen: [{ ListenStream: specified`%t/x` }] } },
      service,
    ),
    own.trigger(
      // @ts-expect-error No service with no file is a template, which `Accept` needs.
      { Socket: { Listen: [{ ListenStream: '/x' }], Accept: true } },
      service,
    ),
    own.trigger(
      // @ts-expect-error systemd-run has no property for SmackLabelIPIn=.
      { Socket: { Listen: [{ ListenStream: '/x' }], SmackLabelIPIn: 'a' } },
      service,
    ),
    own.trigger(
      // @ts-expect-error One call makes one trigger.
      { Timer: { OnActiveSec: ['1h'] }, Path: { PathExists: ['/x'] } },
      service,
    ),
    own.trigger(
      // @ts-expect-error The same with a socket.
      {
        Timer: { OnActiveSec: ['1h'] },
        Socket: { Listen: [{ ListenStream: '/x' }] },
      },
      service,
    ),
    own.trigger(
      // @ts-expect-error The same for a path and a socket.
      {
        Path: { PathExists: ['/x'] },
        Socket: { Listen: [{ ListenStream: '/x' }] },
      },
      service,
    ),
    own.trigger(
      // @ts-expect-error The same for a value that is no literal.
      { ...{ Timer: { OnActiveSec: ['1h'] }, Path: { PathExists: ['/x'] } } },
      service,
    ),
    // @ts-expect-error A transient timer starts the unit of its own name.
    own.trigger({ Timer: { OnActiveSec: ['1h'], Unit: 'b.service' } }, service),
    // @ts-expect-error A transient path starts the unit of its own name.
    own.trigger({ Path: { PathExists: ['/x'], Unit: 'b.service' } }, service),
    // @ts-expect-error A timer needs a trigger.
    own.trigger({ Timer: { AccuracySec: 1 } }, service),
    // @ts-expect-error A socket needs an address.
    own.trigger({ Socket: { SocketMode: 0o600 } }, service),
    // @ts-expect-error The addresses are the lines of `Listen`.
    own.trigger({ Socket: { ListenStream: ['/x'] } }, service),
    // @ts-expect-error A path needs something to watch.
    own.trigger({ Path: { MakeDirectory: true } }, service),
    own.service({
      name: 'a.service',
      // @ts-expect-error systemd-run has no property for TimeoutCleanSec=.
      Service: { ExecStart: ['/bin/x'], TimeoutCleanSec: 1 },
    }),
    own.service({
      name: 'a.service',
      Service: {
        ExecStart: ['/bin/x'],
        Type: 'forking',
        GuessMainPID: false,
      },
    }),
    own.service({
      name: 'a.service',
      Service: {
        ExecStart: ['/bin/x'],
        Type: 'notify-reload',
        ReloadSignal: 'SIGUSR1',
      },
    }),
    own.service({
      name: 'a.service',
      // @ts-expect-error systemd.service(5): "This option is ignored unless Type=forking is set".
      Service: { ExecStart: ['/bin/x'], Type: 'exec', GuessMainPID: false },
    }),
    own.service({
      name: 'a.service',
      // @ts-expect-error The same with no `Type`.
      Service: { ExecStart: ['/bin/x'], GuessMainPID: false },
    }),
    own.service({
      name: 'a.service',
      // @ts-expect-error systemd.service(5): "no effect unless Type=notify-reload is used".
      Service: { ExecStart: ['/bin/x'], Type: 'notify', ReloadSignal: 1 },
    }),
    own.service({
      name: 'a.service',
      // @ts-expect-error The same with no `Type`.
      Service: { ExecStart: ['/bin/x'], ReloadSignal: 1 },
    }),
    own.service({
      name: 'a.service',
      // @ts-expect-error systemd-run runs the path of a program, not a name.
      Service: { ExecStart: ['x'] },
    }),
    own.service({
      name: 'a.service',
      Service: {
        ExecStart: ['/bin/x'],
        // @ts-expect-error A reload of the manager loses the bytes.
        SetCredentialEncrypted: { a: new Uint8Array([1]) },
      },
    }),
    own.service({
      name: 'a.service',
      // @ts-expect-error A reload of the manager loses the time.
      Service: { ExecStart: ['/bin/x'], MemoryPressureThresholdSec: 1 },
    }),
    own.command(
      // @ts-expect-error The same for a scope.
      { ...scope, Scope: { CPUPressureThresholdSec: 1 } },
      'scope',
    ),
    own.service({
      name: 'a.service',
      // @ts-expect-error A reload of the manager loses the policy.
      Service: { ExecStart: ['/bin/x'], NUMAPolicy: 'bind', NUMAMask: [0] },
    }),
    own.service({
      name: 'a.service',
      // @ts-expect-error With no mask, it loses `preferred` too.
      Service: { ExecStart: ['/bin/x'], NUMAPolicy: 'preferred' },
    }),
    own.service({
      name: 'a.service',
      Service: {
        ExecStart: ['/bin/x'],
        NUMAPolicy: 'preferred',
        NUMAMask: [0],
        MemoryMax: '50%',
      },
    }),
    own.service({
      name: 'a.service',
      // @ts-expect-error "Operation refused, unit a.service may be requested by dependency only".
      Unit: { RefuseManualStart: true },
      Service: service.Service,
    }),
    own.command(
      // @ts-expect-error The same for a command.
      { ...service, Unit: { RefuseManualStart: true } },
      'wait',
    ),
    own.command(
      // @ts-expect-error The same for a scope.
      { ...scope, Unit: { RefuseManualStart: true } },
      'scope',
    ),
    own.service({
      name: 'a.service',
      // @ts-expect-error A reload of systemd 259 loses each image.
      Service: { ExecStart: ['/bin/x'], ExtensionImages: ['/a'] },
    }),
    own.service({
      name: 'a.service',
      Service: {
        ExecStart: ['/bin/x'],
        // @ts-expect-error The same for these images.
        MountImages: [{ source: '/a', destination: '/b' }],
      },
    }),
    own.service({
      name: 'a.service',
      // @ts-expect-error The same for the options.
      Service: { ExecStart: ['/bin/x'], RootImageOptions: { root: 'ro' } },
    }),
    own.command(
      // @ts-expect-error "Unknown assignment: RestrictNetworkInterfaces=eth0"
      { ...scope, Scope: { RestrictNetworkInterfaces: ['eth0'] } },
      'scope',
    ),
    // @ts-expect-error Nothing runs without a program.
    own.service({ name: 'a.service', Service: {} }),
    // @ts-expect-error A scope has no key of a process that the manager starts.
    own.command({ ...scope, Scope: { User: 'a' } }, 'scope'),
  ];

  assert.equal(typeof compiles, 'function');
});
