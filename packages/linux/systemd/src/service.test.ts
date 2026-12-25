import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Manager } from './manager.ts';
import { Service, type ServiceExit } from './service.ts';
import { type HandleRow, proveOnMachine } from './testing/handle-rows.ts';
import {
  DISTRIBUTIONS,
  RUNNER_MANAGER,
  SYSTEM_MANAGER,
} from './testing/machine.ts';

/** What each module of this file also gets. */
const IMPORTS = `import { access } from 'node:fs/promises';`;

const OUTCOMES: HandleRow[] = [
  {
    outcome:
      'state() gives the main process, and after it the exit code or the signal that ended it',
    running: RUNNER_MANAGER,
    files: [
      { name: 'runs.service', text: '[Service]\nExecStart=sleep infinity\n' },
      {
        name: 'fails.service',
        text: '[Service]\nType=oneshot\nExecStart=sh -c "exit 7"\n',
      },
    ],
    module: `
      const runs = new systemd.Service(manager, 'runs.service');
      const fails = new systemd.Service(manager, 'fails.service');
      const inactive = { loadState: 'loaded', activeState: 'inactive', subState: 'dead', unitFileState: 'static', result: 'success', mainPid: undefined, lastExit: undefined };
      assert.deepEqual(await runs.state(), inactive);
      await runs.start();
      const { mainPid, ...running } = await runs.state();
      assert.deepEqual(running, { loadState: 'loaded', activeState: 'active', subState: 'running', unitFileState: 'static', result: 'success', lastExit: undefined });
      assert.equal(await manager.unitByPid(mainPid), 'runs.service');
      await assert.rejects(fails.start(), systemd.ProgramFailedError);
      assert.deepEqual(await fails.state(), { ...inactive, activeState: 'failed', subState: 'failed', result: 'exit-code', lastExit: { exitCode: 7 } });
      await runs.kill('SIGKILL', { wait: true });
      assert.deepEqual(await runs.state(), { ...inactive, activeState: 'failed', subState: 'failed', result: 'signal', lastExit: { signal: 'SIGKILL' } });
      assert.deepEqual(await new systemd.Service(manager, 'nope.service').state(), { loadState: 'not-found', activeState: 'inactive' });
    `,
  },
  {
    outcome:
      'kill() sends the signal with its value to the processes that `whom` names, and `wait` resolves when the unit has stopped',
    running: RUNNER_MANAGER,
    files: [
      { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
    ],
    module: `
      const service = new systemd.Service(manager, 'a.service');
      await service.start();
      const { mainPid } = await service.state();
      await service.kill('SIGCONT');
      await service.kill('SIGCONT', { whom: 'cgroup' });
      assert.equal((await service.state()).mainPid, mainPid);
      await assert.rejects(service.kill('SIGCONT', { whom: 'control' }), systemd.ProgramFailedError);
      await assert.rejects(service.kill('RTMIN+1', { whom: 'cgroup', subgroup: '/x', wait: true }), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.deepEqual(error.args.slice(3), ['kill', '--signal=RTMIN+1', '--kill-whom=cgroup', '--kill-subgroup=/x', '--wait', '--', 'a.service']);
        return true;
      });
      await service.kill('SIGTERM', { whom: 'main', wait: true });
      assert.equal((await service.state()).activeState, 'inactive');
    `,
  },
  {
    outcome:
      'state() names the signal that ended the main process as systemd does, also a realtime one, until the next start',
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'a.service',
        text: "[Service]\nExecStart=node -e 'setInterval(() => {}, 1000)'\n",
      },
    ],
    module: `
      const service = new systemd.Service(manager, 'a.service');
      const signals = { SIGUSR2: 'SIGUSR2', SIGSTKFLT: 'SIGSTKFLT', SIGIO: 'SIGIO', SIGPWR: 'SIGPWR', 'RTMIN+0': 'RTMIN+0', 'RTMIN+1': 'RTMIN+1', 'RTMAX-1': 'RTMIN+29', 64: 'RTMIN+30' };
      for (const [sent, signal] of Object.entries(signals)) {
        await service.start();
        assert.equal((await service.state()).lastExit, undefined);
        await service.kill(sent, { wait: true });
        assert.deepEqual((await service.state()).lastExit, { signal });
        await service.resetFailed();
      }
      await service.start();
      await service.kill('RTMIN+2', { value: 7, wait: true });
      assert.deepEqual((await service.state()).lastExit, { signal: 'RTMIN+2' });
      await assert.rejects(service.kill('RTMIN+2', { whom: 'control', value: 7 }), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.deepEqual(error.args.slice(3), ['kill', '--signal=RTMIN+2', '--kill-whom=control', '--kill-value=7', '--', 'a.service']);
        return true;
      });
    `,
  },
  {
    outcome:
      'reload() runs ExecReload= and keeps the process, and rejects for a service that has none',
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'a.service',
        text: '[Service]\nExecStart=sleep infinity\nExecReload=touch /tmp/reloaded\n',
      },
      { name: 'b.service', text: '[Service]\nExecStart=sleep infinity\n' },
    ],
    module: `
      const service = new systemd.Service(manager, 'a.service');
      const plain = new systemd.Service(manager, 'b.service');
      await service.start();
      const { mainPid } = await service.state();
      await service.reload({ jobMode: 'fail' });
      await access('/tmp/reloaded');
      assert.equal((await service.state()).mainPid, mainPid);
      await plain.start();
      await assert.rejects(plain.reload({ jobMode: 'fail', noBlock: true }), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.deepEqual(error.args.slice(3), ['reload', '--job-mode=fail', '--no-block', '--', 'b.service']);
        return true;
      });
    `,
  },
  {
    outcome: 'freeze() stops the processes from running, and thaw() lets them',
    running: RUNNER_MANAGER,
    files: [
      { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
    ],
    module: `
      const service = new systemd.Service(manager, 'a.service');
      await service.start();
      await service.freeze();
      assert.deepEqual(await service.show(['FreezerState']), { FreezerState: 'frozen' });
      await service.thaw();
      assert.deepEqual(await service.show(['FreezerState']), { FreezerState: 'running' });
    `,
  },
  {
    outcome:
      'clean() removes the folders that it names, and rejects while the service runs',
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'a.service',
        text: '[Service]\nType=exec\nExecStart=sleep infinity\nStateDirectory=a\nCacheDirectory=a\nLogsDirectory=a\n',
      },
    ],
    module: `
      const service = new systemd.Service(manager, 'a.service');
      await service.start();
      await assert.rejects(service.clean(['state']), systemd.ProgramFailedError);
      await service.stop();
      const folders = ['/home/runner/.local/state/a', '/home/runner/.cache/a'];
      for (const path of folders) await access(path);
      await service.clean(['state', 'cache']);
      for (const path of folders) await assert.rejects(access(path), { code: 'ENOENT' });
      await access('/home/runner/.local/state/log/a');
    `,
  },
  {
    outcome:
      'logLevel() and logTarget() read what setLogLevel() and setLogTarget() set, and a service with no bus name rejects',
    running: SYSTEM_MANAGER,
    files: [
      { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
    ],
    module: `
      const logind = new systemd.Service(manager, 'systemd-logind.service');
      await logind.setLogLevel('debug');
      assert.equal(await logind.logLevel(), 'debug');
      await logind.setLogLevel('info');
      assert.equal(await logind.logLevel(), 'info');
      await logind.setLogTarget('console');
      assert.equal(await logind.logTarget(), 'console');
      const plain = new systemd.Service(manager, 'a.service');
      await assert.rejects(plain.logLevel(), systemd.ProgramFailedError);
      await assert.rejects(new systemd.Service(manager, 'nope.service').logTarget(), systemd.UnitNotFoundError);
    `,
  },
  {
    outcome:
      'bind() and mountImage() of a service with no mount namespace reject, and their `args` have the paths and the options that the caller gave',
    running: SYSTEM_MANAGER,
    files: [
      { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
    ],
    module: `
      const service = new systemd.Service(manager, 'a.service');
      await service.start();
      const args = async (call) => {
        const error = await call.then(() => assert.fail('resolved'), (reason) => reason);
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.match(error.stderr, /not running in private mount namespace/);
        return error.args.slice(3);
      };
      const all = { readOnly: true, mkdir: true };
      assert.deepEqual(await args(service.bind('/etc/hostname')), ['bind', '--', 'a.service', '/etc/hostname']);
      assert.deepEqual(await args(service.bind('/etc/hostname', { ...all, destination: '/run/h' })), ['bind', '--mkdir', '--read-only', '--', 'a.service', '/etc/hostname', '/run/h']);
      assert.deepEqual(await args(service.mountImage('/x.raw', '/run/x')), ['mount-image', '--', 'a.service', '/x.raw', '/run/x']);
      assert.deepEqual(await args(service.mountImage('/x.raw', '/run/x', all)), ['mount-image', '--mkdir', '--', 'a.service', '/x.raw', '/run/x', 'ro']);
    `,
  },
];

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    OUTCOMES.map((row) => ({ ...row, distribution })),
  ),
  ({ outcome, running, files, module, distribution }) =>
    test(`${outcome}, on systemd ${distribution.release}`, (t) =>
      proveOnMachine(
        distribution,
        { running, files, module: IMPORTS + module },
        t.signal,
      )),
);

void test('each signal of lastExit is one that kill() takes', () => {
  const options = { env: {}, clock: globalThis };
  const service = new Service(new Manager(['--user'], options), 'a.service');

  const compiles = ({ signal }: ServiceExit) =>
    signal === undefined ? undefined : service.kill(signal);

  assert.equal(typeof compiles, 'function');
});

void test('a call that systemd refuses for each service does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const user = new Service(new Manager(['--user'], options), 'a.service');
  const refused = [
    // @ts-expect-error "only supported by system manager"
    () => user.bind('/etc/hostname'),
    // @ts-expect-error "only supported by system manager"
    () => user.mountImage('/x.raw', '/run/x'),
    // @ts-expect-error a subgroup needs `whom: 'cgroup'`
    () => user.kill('SIGTERM', { whom: 'main', subgroup: '/x' }),
    // @ts-expect-error "Value parameter only accepted for realtime signals"
    () => user.kill('SIGTERM', { value: 7 }),
    // @ts-expect-error a number does not say that the signal is a realtime one
    () => user.kill(35, { value: 7 }),
    // @ts-expect-error systemd sends nothing to a cgroup when there is a value
    () => user.kill('RTMIN+1', { whom: 'cgroup', value: 7 }),
    // @ts-expect-error "--kill-subgroup= and --kill-value= may not be combined."
    () => user.kill('RTMIN+1', { whom: 'cgroup', subgroup: '/x', value: 7 }),
    // @ts-expect-error the last realtime signal is RTMIN+30
    (): ServiceExit => ({ signal: 'RTMIN+31' }),
    // @ts-expect-error systemd counts signal 34 from RTMIN, and only 32 and 33 have no name
    (): ServiceExit => ({ signal: 34 }),
    // @ts-expect-error "Isolate is only valid for start."
    () => user.reload({ jobMode: 'isolate' }),
    // @ts-expect-error `--what=` with nothing
    () => user.clean([]),
  ];
  assert.equal(refused.length, 11);
});
