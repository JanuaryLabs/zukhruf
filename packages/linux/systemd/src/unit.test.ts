import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Automount } from './automount.ts';
import { Device } from './device.ts';
import {
  ManagerUnavailableError,
  PermissionDeniedError,
  type ProgramError,
  ProgramFailedError,
  UnitMaskedError,
  UnitNotFoundError,
  UnitRefusedError,
} from './errors.ts';
import { Manager } from './manager.ts';
import { Mount } from './mount.ts';
import { PathUnit } from './path.ts';
import { Scope } from './scope.ts';
import { Service } from './service.ts';
import { Slice } from './slice.ts';
import { Socket } from './socket.ts';
import { Swap } from './swap.ts';
import { Target } from './target.ts';
import { type HandleRow, proveOnMachine } from './testing/handle-rows.ts';
import {
  RUNNER_MANAGER,
  type RunningManager,
  SYSTEM_MANAGER,
} from './testing/machine.ts';
import { Timer } from './timer.ts';
import { Unit } from './unit.ts';

interface Outcome extends HandleRow {}

/** What each module of this file also gets: the `folder` of the running manager, and `other`, the system manager. */
const prelude = ({ folder }: RunningManager) => `
  import { symlink, writeFile } from 'node:fs/promises';
  const options = { env: process.env, clock: globalThis };
  const folder = '${folder}';
  const other = new systemd.Manager(['--system'], options);
`;

const OUTCOMES: Outcome[] = [
  {
    outcome:
      'state() gives the three words of a loaded unit, and says why the manager has no usable definition',
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'a.service',
        text: '[Service]\nExecStart=sleep infinity\n[Install]\nWantedBy=default.target\n',
      },
      { name: 'b.service', text: '[Service]\nExecStart=sleep infinity\n' },
      {
        name: 'two.service',
        text: '[Service]\nExecStart=true\nExecStart=true\n',
      },
      { name: 'junk.service', text: '[Service\n' },
    ],
    module: `
      await symlink('/dev/null', folder + '/masked.service');
      await manager.reload();
      await manager.systemctl(['start', '--', 'b.service']);
      const state = (name) => new systemd.Unit(manager, name).state();
      assert.deepEqual(await state('a.service'), { loadState: 'loaded', activeState: 'inactive', subState: 'dead', unitFileState: 'disabled' });
      assert.deepEqual(await state('b.service'), { loadState: 'loaded', activeState: 'active', subState: 'running', unitFileState: 'static' });
      assert.deepEqual(await state('-.slice'), { loadState: 'loaded', activeState: 'active', subState: 'active', unitFileState: undefined });
      assert.deepEqual(await state('nope.service'), { loadState: 'not-found', activeState: 'inactive' });
      assert.deepEqual(await state('masked.service'), { loadState: 'masked', activeState: 'inactive' });
      const two = await state('two.service');
      assert.equal(two.loadState, 'bad-setting');
      assert.match(two.loadError, /bad unit file setting/);
      const junk = await state('junk.service');
      assert.equal(junk.loadState, 'error');
      assert.match(junk.loadError, /failed to load properly/);
    `,
  },
  {
    outcome:
      'start(), restart(), tryRestart(), reloadOrRestart(), tryReloadOrRestart() and stop() do to a unit what their verbs say',
    running: RUNNER_MANAGER,
    files: [
      { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
      {
        name: 'r.service',
        text: '[Service]\nExecStart=sleep infinity\nExecReload=true\n',
      },
    ],
    module: `
      const unit = new systemd.Unit(manager, 'a.service');
      const reloads = new systemd.Unit(manager, 'r.service');
      const pid = async (name) => (await manager.systemctl(['show', '--property=MainPID', '--value', '--', name])).trim();
      const pids = [];
      const running = async () => {
        const now = await pid('a.service');
        assert.notEqual(now, '0');
        assert.ok(!pids.includes(now), 'the same process as before');
        pids.push(now);
      };
      const stopped = async () => assert.equal(await pid('a.service'), '0');
      await unit.tryRestart();
      await unit.tryReloadOrRestart();
      await stopped();
      await unit.start();
      await running();
      await unit.restart();
      await running();
      await unit.tryRestart();
      await running();
      await unit.reloadOrRestart();
      await running();
      await unit.tryReloadOrRestart();
      await running();
      await unit.stop();
      await stopped();
      await unit.restart();
      await running();
      await reloads.start();
      const before = await pid('r.service');
      await reloads.reloadOrRestart();
      await reloads.tryReloadOrRestart();
      assert.equal(await pid('r.service'), before);
    `,
  },
  {
    outcome:
      'start() resolves when the program of a oneshot ended, `noBlock` when the job is in the queue, and `wait` when a service has stopped again',
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'once.service',
        text: "[Service]\nType=oneshot\nExecStart=sh -c 'until [ -e /tmp/go ]; do sleep 0.05; done'\n",
      },
      {
        name: 'runs.service',
        text: "[Service]\nExecStart=sh -c 'until [ -e /tmp/go ]; do sleep 0.05; done'\n",
      },
      {
        name: 'fails.service',
        text: '[Service]\nExecStart=sh -c "exit 7"\n',
      },
    ],
    module: `
      import { execFileSync } from 'node:child_process';
      const signal = () => AbortSignal.timeout(1000);
      const once = new systemd.Unit(manager, 'once.service');
      const runs = new systemd.Unit(manager, 'runs.service');
      await once.start({ noBlock: true });
      assert.equal((await once.state()).activeState, 'activating');
      await assert.rejects(once.start({ signal: signal() }), { name: 'TimeoutError' });
      await runs.start();
      await assert.rejects(runs.start({ wait: true, signal: signal() }), { name: 'TimeoutError' });
      const ended = runs.start({ wait: true });
      await writeFile('/tmp/go', '');
      await ended;
      assert.equal((await runs.state()).activeState, 'inactive');
      await once.start();
      for (const verb of ['start', 'restart'])
        await assert.rejects(new systemd.Unit(manager, 'fails.service')[verb]({ wait: true }), (error) => {
          assert.ok(error instanceof systemd.ProgramFailedError, error);
          assert.equal(error.stderr, '');
          return true;
        }, verb);
      // systemd forgets this one as soon as it failed, so a question about it would say that it was never there.
      execFileSync('systemd-run', ['--user', '--quiet', '--unit=forgotten.service', '--property=CollectMode=inactive-or-failed', 'sleep', 'infinity']);
      const forgotten = new systemd.Service(manager, 'forgotten.service');
      await forgotten.kill('SIGKILL', { wait: true });
      assert.deepEqual(await forgotten.state(), { loadState: 'not-found', activeState: 'inactive' });
    `,
  },
  {
    outcome:
      'a verb that fails rejects with the class that the manager gives for the unit, not for the exit code',
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'needs.service',
        text: '[Unit]\nRequires=gone.service\nAfter=gone.service\n[Service]\nExecStart=true\n',
      },
      {
        name: 'manual.service',
        text: '[Unit]\nRefuseManualStart=yes\n[Service]\nExecStart=true\n',
      },
      {
        name: 'fails.service',
        text: '[Service]\nType=oneshot\nExecStart=false\n',
      },
      {
        name: 'slow.service',
        text: '[Service]\nType=oneshot\nTimeoutStartSec=1\nExecStart=sleep infinity\n',
      },
      {
        name: 'two.service',
        text: '[Service]\nExecStart=true\nExecStart=true\n',
      },
    ],
    module: `
      await symlink('/dev/null', folder + '/masked.service');
      await manager.reload();
      const start = (name, on = manager) => new systemd.Unit(on, name).start();
      const nope = new systemd.Unit(manager, 'nope.service');
      for (const verb of ['start', 'stop', 'isolate', 'resetFailed', 'cat'])
        await assert.rejects(nope[verb](), (error) => {
          assert.ok(error instanceof systemd.UnitNotFoundError, error);
          assert.equal(error.unit, 'nope.service');
          return true;
        });
      await assert.rejects(start('masked.service'), (error) => {
        assert.ok(error instanceof systemd.UnitMaskedError, error);
        assert.equal(error.unit, 'masked.service');
        assert.equal(error.exitCode, 1);
        return true;
      });
      await assert.rejects(start('two.service'), (error) => {
        assert.ok(error instanceof systemd.UnitRefusedError, error);
        assert.equal(error.unit, 'two.service');
        assert.equal(error.exitCode, 1);
        assert.match(error.loadError, /bad unit file setting/);
        return true;
      });
      for (const [name, words] of [
        ['needs.service', /gone\\.service not found/],
        ['manual.service', /requested by dependency only/],
        ['fails.service', /control process exited with error code/],
        ['slow.service', /a timeout was exceeded/],
      ])
        await assert.rejects(start(name), (error) => {
          assert.ok(error instanceof systemd.ProgramFailedError, error);
          assert.match(error.stderr, words);
          return true;
        });
      await assert.rejects(start('nope.service', other), systemd.PermissionDeniedError);
      const away = new systemd.Manager(['--user'], { env: { PATH: process.env.PATH }, clock: globalThis });
      await assert.rejects(start('nope.service', away), systemd.ManagerUnavailableError);
    `,
  },
  {
    outcome:
      'wait() resolves when the unit has stopped, also when its program failed',
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'fails.service',
        text: "[Service]\nExecStart=sh -c 'until [ -e /tmp/go ]; do sleep 0.05; done; exit 7'\n",
      },
    ],
    module: `
      const unit = new systemd.Unit(manager, 'fails.service');
      await unit.start();
      await assert.rejects(unit.wait({ signal: AbortSignal.timeout(1000) }), { name: 'TimeoutError' });
      const ended = unit.wait();
      await writeFile('/tmp/go', '');
      await ended;
      assert.equal((await unit.state()).activeState, 'failed');
    `,
  },
  {
    outcome:
      'setProperties() changes a service that runs, and a reload keeps each value and each reset, with `runtime` and without it',
    running: SYSTEM_MANAGER,
    files: [
      {
        name: 'a.service',
        text: '[Service]\nExecStart=sleep infinity\nIPAddressAllow=10.0.0.9\n',
      },
      {
        name: 'b.service',
        text: '[Service]\nExecStart=sleep infinity\nIPAddressAllow=10.0.0.9\n',
      },
    ],
    module: `
      import { dirname } from 'node:path';
      for (const [name, options, dropIns] of [
        ['a.service', { runtime: true }, '/run/systemd/system.control/a.service.d'],
        ['b.service', {}, '/etc/systemd/system.control/b.service.d'],
      ]) {
        const service = new systemd.Service(manager, name);
        await service.start();
        const names = ['CPUWeight', 'Description', 'DeviceAllow', 'IPAccounting', 'IPAddressAllow', 'MemoryMax', 'RestrictNetworkInterfaces'];
        const before = await service.show(names);
        // systemd keeps no order for the lists.
        const now = async () => Object.fromEntries(Object.entries(await service.show(names)).map(([key, value]) => [key, value.split(/[\\n ]/).sort().join(' ')]));
        const holds = async (values) => {
          assert.deepEqual(await now(), values);
          await manager.reload();
          assert.deepEqual(await now(), values);
        };

        await service.setProperties({
          CPUWeight: 'idle',
          Description: '100% %n \\\\ "b"',
          DeviceAllow: [{ device: '/dev/null', access: 'rw' }, { device: 'char-pts', access: 'r' }],
          IPAccounting: true,
          IPAddressAllow: ['10.0.0.1', 'localhost'],
          MemoryMax: '64M',
          RestrictNetworkInterfaces: { deny: ['lo', 'eth0'] },
        }, options);
        const set = {
          CPUWeight: 'idle',
          Description: '"b" %n 100% \\\\',
          DeviceAllow: '/dev/null char-pts r rw',
          IPAccounting: 'yes',
          IPAddressAllow: '10.0.0.1/32 10.0.0.9/32 127.0.0.0/8 ::1/128',
          MemoryMax: '67108864',
          RestrictNetworkInterfaces: 'eth0 ~lo',
        };
        const interfaces = (await now()).RestrictNetworkInterfaces;
        assert.match(interfaces, /^(?:eth0 ~lo|lo ~eth0)$/);
        await holds({ ...set, RestrictNetworkInterfaces: interfaces });

        await service.setProperties({
          CPUWeight: { reset: true },
          Description: { reset: true },
          DeviceAllow: { reset: true, then: [{ device: '/dev/zero', access: 'r' }] },
          IPAddressAllow: { reset: true },
          MemoryMax: { reset: true },
        }, options);
        await holds({
          CPUWeight: before.CPUWeight.split(' ').sort().join(' '),
          Description: name,
          DeviceAllow: '/dev/zero r',
          IPAccounting: 'yes',
          IPAddressAllow: '',
          MemoryMax: 'infinity',
          RestrictNetworkInterfaces: interfaces,
        });

        await service.setProperties({ Markers: ['+needs-restart'] }, options);
        assert.deepEqual(await service.show(['Markers']), { Markers: 'needs-restart' });
        await service.setProperties({ Markers: ['-needs-restart'] }, options);
        assert.deepEqual(await service.show(['Markers']), { Markers: '' });

        const { DropInPaths } = await service.show(['DropInPaths']);
        assert.deepEqual([...new Set(DropInPaths.split(' ').map((path) => dirname(path)))], [dropIns]);
      }
    `,
  },
  {
    outcome:
      'a value that setProperties() has and systemd refuses is in stderr, and not in the message or the stack',
    running: RUNNER_MANAGER,
    files: [],
    module: `
      const loaded = new systemd.Slice(manager, 'a.slice');
      const missing = new systemd.Service(manager, 'nope.service');
      const calls = [() => loaded.setProperties({ MemoryMax: 'hunter2' }), () => loaded.setProperties({ IPAddressAllow: ['hunter2'] }), () => missing.setProperties({ MemoryMax: 'hunter2' })];
      for (const call of calls)
        await assert.rejects(call(), (error) => {
          assert.ok(error instanceof systemd.ProgramError, error);
          assert.match(error.stderr, /hunter2/);
          assert.doesNotMatch(error.stack, /hunter2/);
          assert.match(error.message, /Its words are in stderr, and they can quote the values$/);
          return true;
        });
    `,
  },
  {
    outcome:
      'show() gives each property with its lines, related() the names of a relation, also an escaped one, and cat() the text of the file',
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'a.service',
        text: '[Unit]\nDescription=x=y\n[Service]\nType=oneshot\nExecStart=true one\nExecStart=true two\n',
      },
      { name: 'a.timer', text: '[Timer]\nOnActiveSec=1h\nOnActiveSec=2h\n' },
      { name: 'b.timer', text: '[Timer]\nOnCalendar=daily\nUnit=a.service\n' },
      {
        name: 'lines.service',
        text: '[Service]\nType=oneshot\nExecStart=sh -c "true\\n\\nMainPID=99 tail"\n',
      },
      {
        name: 'job@.service',
        text: '[Service]\nExecStart=true\n[Install]\nWantedBy=mine.target\n',
      },
      { name: 'mine.target', text: '[Unit]\nDescription=mine\n' },
    ],
    module: `
      const job = systemd.instanceName('job@.service', 'my-data');
      await new systemd.UnitFiles(manager).enable([job]);
      await manager.reload();
      const service = new systemd.Service(manager, 'a.service');
      const facts = await service.show(['Description', 'ExecStart', 'StatusText']);
      assert.deepEqual(Object.keys(facts), ['Description', 'ExecStart', 'StatusText']);
      assert.equal(facts.Description, 'x=y');
      assert.equal(facts.StatusText, '');
      assert.match(facts.ExecStart, /^\\{.*true one.*\\}\\n\\{.*true two.*\\}$/);
      const { ExecStart } = await new systemd.Service(manager, 'lines.service').show(['ExecStart']);
      assert.match(ExecStart, /^\\{.*=sh -c true\\n\\nMainPID=99 tail ;.*\\}$/);
      assert.deepEqual(await new systemd.Unit(manager, 'mine.target').related('Wants'), [job]);
      const calendar = new systemd.Timer(manager, 'b.timer');
      await calendar.start();
      await new systemd.Unit(manager, 'a.timer').start();
      assert.deepEqual(await calendar.show(['TimersMonotonic']), { TimersMonotonic: '' });
      assert.deepEqual((await service.related('TriggeredBy')).toSorted(), ['a.timer', 'b.timer']);
      assert.deepEqual(await service.related('WantedBy'), []);
      assert.match(await service.cat(), /^# .*a\\.service\\n\\[Unit\\]\\nDescription=x=y\\n/);
    `,
  },
];

void test.each(OUTCOMES, ({ outcome, running, files, module }) =>
  test(outcome, (t) =>
    proveOnMachine(
      { running, files, module: prelude(running) + module },
      t.signal,
    ),
  ),
);

void test('a handle refuses the name *.service', () => {
  const manager = new Manager(['--user'], { env: {}, clock: globalThis });
  assert.throws(() => new Unit(manager, '*.service'), RangeError);
});

const EXIT = {
  program: 'systemctl',
  args: [],
  exitCode: 1,
  stdout: 'hunter2',
} as const;

void test.each(
  [
    {
      what: 'systemd-run',
      exit: { program: 'systemd-run', args: ['--user', '--', '/x'] },
    },
    {
      what: 'systemd-mount',
      exit: { program: 'systemd-mount', args: ['--user', '--', 'a', '/x'] },
    },
    {
      what: 'systemctl set-property',
      exit: {
        program: 'systemctl',
        args: ['--system', '--no-pager', 'set-property', '--', 'a.service'],
      },
    },
  ] satisfies {
    what: string;
    exit: Pick<ProgramError, 'program' | 'args'>;
  }[],
  ({ what, exit }) =>
    test(`no message has the words of ${what}, which can quote a value`, () => {
      const failed = { ...EXIT, ...exit, stderr: "value 'hunter2'" };

      const errors = [
        new ProgramFailedError(failed),
        new UnitNotFoundError(failed, 'a.service'),
        new UnitMaskedError(failed, 'a.service'),
        new UnitRefusedError(failed, 'a.service', 'hunter2'),
        new ManagerUnavailableError(failed),
        new PermissionDeniedError(new ProgramFailedError(failed)),
      ];

      for (const { message } of errors) {
        assert.match(message, /Its words are in stderr/);
        assert.doesNotMatch(message, /hunter2/);
      }
    }),
);

void test.each(
  [
    {
      what: 'set-property has the name of each property',
      program: 'systemctl',
      args: [
        '--system',
        '--no-pager',
        'set-property',
        '--runtime',
        '--',
        'a.service',
        'Description=hunter2\nA=hunter2',
        'CPUWeight=',
      ],
      kept: [
        '--system',
        '--no-pager',
        'set-property',
        '--runtime',
        '--',
        'a.service',
        'Description',
        'CPUWeight',
      ],
    },
    {
      what: 'set-environment has the name of each variable, also of one that looks like an option',
      program: 'systemctl',
      args: ['--user', 'set-environment', '--', 'A=hunter2', '-B=hunter2=x'],
      kept: ['--user', 'set-environment', '--', 'A', '-B'],
    },
    {
      what: 'systemd-run has the name of each property, and ends in front of the words of the command',
      program: 'systemd-run',
      args: [
        '--user',
        '--job-mode=fail',
        '--timer-property=OnActiveSec=hunter2',
        '--unit=a.service',
        '--property=Environment=TOKEN=hunter2\nhunter2',
        '--',
        '/bin/x',
        'hunter2',
      ],
      kept: [
        '--user',
        '--job-mode=fail',
        '--timer-property=OnActiveSec',
        '--unit=a.service',
        '--property=Environment',
        '--',
      ],
    },
    {
      what: 'systemd-mount has the name of each option and of each property, the source and the folder',
      program: 'systemd-mount',
      args: [
        '--system',
        '--no-block',
        '--type=hunter2',
        '--options=password=hunter2\nhunter2',
        '--property=Environment=TOKEN=hunter2',
        '--automount=yes',
        '--timeout-idle-sec=hunter2',
        '--',
        '//host/a=b',
        '/mnt/a=b',
      ],
      kept: [
        '--system',
        '--no-block',
        '--type',
        '--options',
        '--property=Environment',
        '--automount=yes',
        '--timeout-idle-sec',
        '--',
        '//host/a=b',
        '/mnt/a=b',
      ],
    },
    {
      what: 'busctl has the processes, the scope and its slice, and the name of the description',
      program: 'busctl',
      args: [
        '--user',
        'call',
        '--',
        'StartTransientUnit',
        'ssa(sv)a(sa(sv))',
        'a.scope',
        'fail',
        '3',
        'PIDs',
        'au',
        '1',
        '7',
        'Description',
        's',
        'hunter2',
        'Slice',
        's',
        'a.slice',
        '0',
      ],
      kept: [
        '--user',
        'call',
        '--',
        'StartTransientUnit',
        'ssa(sv)a(sa(sv))',
        'a.scope',
        'fail',
        '3',
        'PIDs',
        'au',
        '1',
        '7',
        'Description',
        's',
        'Slice',
        's',
        'a.slice',
        '0',
      ],
    },
  ] satisfies {
    what: string;
    program: ProgramError['program'];
    args: string[];
    kept: string[];
  }[],
  ({ what, program, args, kept }) =>
    test(`the args of an error have no value of a setting: ${what}`, () => {
      const failure = new ProgramFailedError({
        ...EXIT,
        stdout: '',
        stderr: 'no',
        program,
        args,
      });

      const errors = [failure, new UnitNotFoundError(failure, 'a.service')];

      for (const error of errors) {
        assert.deepEqual(error.args, kept);
        assert.doesNotMatch(inspect(error, { depth: Infinity }), /hunter2/);
      }
    }),
);

/** A manager whose `systemctl` is this program, with its `#!` line. */
async function standIn(program: string) {
  const folder = await new TemporaryFiles().directory('systemctl-', {
    files: { systemctl: program },
  });
  await chmod(join(folder.path, 'systemctl'), 0o755);
  return {
    manager: new Manager(['--system'], {
      env: { PATH: folder.path },
      clock: globalThis,
    }),
    [Symbol.asyncDispose]: () => folder[Symbol.asyncDispose](),
  };
}

const NODE = `#!${process.execPath}\n`;

void test('an aborted signal ends each call of a handle with its reason', async () => {
  // Arrange
  await using machine = await standIn(`${NODE}setTimeout(() => {}, 1000);`);
  const { manager } = machine;
  const reason = new Error('stop');
  const options = { signal: AbortSignal.abort(reason) };
  const unit = new Unit(manager, 'a.service');
  const service = new Service(manager, 'a.service');
  const timer = new Timer(manager, 'a.timer');
  const mount = new Mount(manager, 'a.mount');
  const slice = new Slice(manager, 'a.slice');
  const scope = new Scope(manager, 'a.scope');

  // Act
  const ended = await Promise.allSettled([
    unit.state(options),
    unit.show(['Id'], options),
    unit.related('Wants', options),
    unit.cat(options),
    unit.start(options),
    unit.stop(options),
    unit.restart(options),
    unit.tryRestart(options),
    unit.reloadOrRestart(options),
    unit.tryReloadOrRestart(options),
    unit.isolate(options),
    unit.wait(options),
    unit.resetFailed(options),
    service.state(options),
    service.kill('SIGTERM', options),
    service.clean(['state'], options),
    service.reload(options),
    service.freeze(options),
    service.thaw(options),
    service.bind('/x', options),
    service.mountImage('/x.raw', '/x', options),
    service.logLevel(options),
    service.setLogLevel('info', options),
    service.logTarget(options),
    service.setLogTarget('journal', options),
    timer.state(options),
    timer.cleanState(options),
    new Socket(manager, 'a.socket').state(options),
    new Socket(manager, 'a.socket').kill('SIGTERM', options),
    mount.state(options),
    mount.reload(options),
    new Swap(manager, 'a.swap').state(options),
    new Automount(manager, 'a.automount').state(options),
    new Target(manager, 'a.target').state(options),
    new PathUnit(manager, 'a.path').state(options),
    new Device(manager, 'a.device').state(options),
    unit.setProperties({}, options),
    service.setProperties({}, options),
    new Swap(manager, 'a.swap').setProperties({}, options),
    new Socket(manager, 'a.socket').setProperties({}, options),
    slice.setProperties({}, options),
    scope.setProperties({}, options),
    timer.setProperties({}, options),
    new PathUnit(manager, 'a.path').setProperties({}, options),
    new Target(manager, 'a.target').setProperties({}, options),
    new Automount(manager, 'a.automount').setProperties({}, options),
    new Device(manager, 'a.device').setProperties({}, options),
    slice.state(options),
    slice.kill('SIGTERM', options),
    slice.freeze(options),
    slice.thaw(options),
    scope.state(options),
    scope.stop(options),
    scope.kill('SIGTERM', options),
    scope.freeze(options),
    scope.thaw(options),
    scope.resetFailed(options),
  ]);

  // Assert
  assert.deepEqual(
    ended,
    ended.map(() => ({ status: 'rejected', reason })),
  );
});
