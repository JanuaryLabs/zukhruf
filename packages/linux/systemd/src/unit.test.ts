import assert from 'node:assert/strict';
import { access, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';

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
import { type Connection, Manager, type SystemConnection } from './manager.ts';
import { Mount } from './mount.ts';
import type { UnitName } from './names.ts';
import { PathUnit } from './path.ts';
import { Scope } from './scope.ts';
import { type LoadedService, Service } from './service.ts';
import { Slice } from './slice.ts';
import { Socket } from './socket.ts';
import { Swap } from './swap.ts';
import { Target } from './target.ts';
import { type HandleRow, proveOnMachine } from './testing/handle-rows.ts';
import {
  DEBIAN,
  DISTRIBUTIONS,
  type Distribution,
  RUNNER_MANAGER,
  type RunningManager,
  SYSTEM_MANAGER,
  UBUNTU,
} from './testing/machine.ts';
import { type LoadedTimer, Timer } from './timer.ts';
import {
  type LiveInterfaces,
  type LiveManagedOOM,
  type LiveProperties,
  type LiveUnitProperties,
  type StartableUnit,
  Unit,
} from './unit.ts';
import { specified } from './values.ts';

/** `wait()` needs systemd 263, so a row names the distributions that it is proved on. */
interface Outcome extends HandleRow {
  distributions: readonly Distribution[];
}

/** What each module of this file also gets: the `folder` of the running manager, and `other`, the system manager. */
const prelude = ({ folder }: RunningManager) => `
  import { rm, symlink, writeFile } from 'node:fs/promises';
  const options = { env: process.env, clock: globalThis };
  const folder = '${folder}';
  const other = new systemd.Manager(['--system'], options);
`;

const OUTCOMES: Outcome[] = [
  {
    outcome:
      'state() gives the three words of a loaded unit, and says why the manager has no usable definition',
    distributions: DISTRIBUTIONS,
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
      'state() of a unit that runs after its file changed gives the state of the file that the manager read first, and after a reload the load state and that it is active',
    distributions: DISTRIBUTIONS,
    running: RUNNER_MANAGER,
    files: [
      { name: 'read.service', text: '[Service]\nExecStart=sleep infinity\n' },
      { name: 'gone.service', text: '[Service]\nExecStart=sleep infinity\n' },
      {
        name: 'covered.service',
        text: '[Service]\nExecStart=sleep infinity\n',
      },
      { name: 'broken.service', text: '[Service]\nExecStart=sleep infinity\n' },
      {
        name: 'odd.service',
        text: '[Service]\nExecStart=sleep infinity\n[Install]\nAlso=/x\n',
      },
    ],
    module: `
      await manager.systemctl(['start', '--', 'read.service', 'gone.service', 'covered.service', 'broken.service', 'odd.service']);
      const state = (name) => new systemd.Unit(manager, name).state();
      const loaded = { loadState: 'loaded', activeState: 'active', subState: 'running' };
      assert.deepEqual(await state('read.service'), { ...loaded, unitFileState: 'static' });
      await rm(folder + '/read.service');
      await symlink('/dev/null', folder + '/read.service');
      assert.deepEqual(await state('read.service'), { ...loaded, unitFileState: 'static' });
      assert.equal(await new systemd.UnitFiles(manager).state('read.service'), 'masked');
      await rm(folder + '/gone.service');
      await rm(folder + '/covered.service');
      await symlink('/dev/null', folder + '/covered.service');
      await writeFile(folder + '/broken.service', '[Service\\n');
      assert.deepEqual(await state('gone.service'), { ...loaded, unitFileState: 'bad' });
      assert.deepEqual(await state('covered.service'), { ...loaded, unitFileState: 'masked' });
      await manager.reload();
      assert.deepEqual(await state('odd.service'), { ...loaded, unitFileState: 'bad' });
      assert.deepEqual(await state('gone.service'), { loadState: 'not-found', activeState: 'active' });
      assert.deepEqual(await state('covered.service'), { loadState: 'masked', activeState: 'active' });
      const { loadError, ...broken } = await state('broken.service');
      assert.deepEqual(broken, { loadState: 'error', activeState: 'active' });
      assert.match(loadError, /failed to load properly/);
      await new systemd.Unit(manager, 'gone.service').stop();
      assert.deepEqual(await state('gone.service'), { loadState: 'not-found', activeState: 'inactive' });
    `,
  },
  {
    outcome:
      'start(), restart(), tryRestart(), reloadOrRestart(), tryReloadOrRestart() and stop() do to a unit what their verbs say',
    distributions: DISTRIBUTIONS,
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
    distributions: DISTRIBUTIONS,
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
      'each verb of a job passes the options that the caller gave, and no other',
    distributions: DISTRIBUTIONS,
    running: RUNNER_MANAGER,
    files: [],
    module: `
      const unit = new systemd.Unit(manager, 'nope.service');
      const args = async (call) => {
        const error = await call.then(() => assert.fail('resolved'), (reason) => reason);
        assert.ok(error instanceof systemd.UnitNotFoundError, error);
        return error.args.slice(3);
      };
      const given = { jobMode: 'fail', noBlock: true };
      const passed = ['--job-mode=fail', '--no-block', '--', 'nope.service'];
      assert.deepEqual(await args(unit.start()), ['start', '--', 'nope.service']);
      assert.deepEqual(await args(unit.start(given)), ['start', ...passed]);
      assert.deepEqual(await args(unit.start({ wait: true })), ['start', '--wait', '--', 'nope.service']);
      assert.deepEqual(await args(unit.restart(given)), ['restart', ...passed]);
      assert.deepEqual(await args(unit.stop(given)), ['stop', ...passed]);
      assert.deepEqual(await args(unit.tryRestart(given)), ['try-restart', ...passed]);
      assert.deepEqual(await args(unit.reloadOrRestart(given)), ['reload-or-restart', ...passed]);
      assert.deepEqual(await args(unit.tryReloadOrRestart(given)), ['try-reload-or-restart', ...passed]);
      assert.deepEqual(await args(unit.isolate({ noBlock: true })), ['isolate', '--no-block', '--', 'nope.service']);
    `,
  },
  {
    outcome:
      'isolate() stops the units that the target does not need, and rejects for a unit without AllowIsolate=',
    distributions: DISTRIBUTIONS,
    running: RUNNER_MANAGER,
    files: [
      { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
      {
        name: 'alone.target',
        text: '[Unit]\nAllowIsolate=yes\nRequires=basic.target\n',
      },
    ],
    module: `
      const unit = new systemd.Unit(manager, 'a.service');
      await unit.start();
      await assert.rejects(unit.isolate(), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.match(error.stderr, /may not be isolated/);
        return true;
      });
      assert.equal((await unit.state()).activeState, 'active');
      await new systemd.Unit(manager, 'alone.target').isolate();
      assert.equal((await unit.state()).activeState, 'inactive');
    `,
  },
  {
    outcome:
      'a verb that fails rejects with the class that the manager gives for the unit, not for the exit code',
    distributions: DISTRIBUTIONS,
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
      'a verb for what runs names the unit only when it is not there, and another failure on a unit that runs with no file stays a ProgramFailedError',
    distributions: DISTRIBUTIONS,
    running: RUNNER_MANAGER,
    files: [
      { name: 'gone.service', text: '[Service]\nExecStart=sleep infinity\n' },
      {
        name: 'covered.service',
        text: '[Service]\nExecStart=sleep infinity\n',
      },
      { name: 'broken.service', text: '[Service]\nExecStart=sleep infinity\n' },
    ],
    module: `
      const names = ['gone.service', 'covered.service', 'broken.service'];
      await manager.systemctl(['start', '--', ...names]);
      await rm(folder + '/gone.service');
      await rm(folder + '/covered.service');
      await symlink('/dev/null', folder + '/covered.service');
      await writeFile(folder + '/broken.service', '[Service\\n');
      await manager.reload();
      const fails = (call, type) =>
        assert.rejects(call, (error) => {
          assert.equal(error.constructor, type, error);
          return true;
        });
      const classes = [systemd.UnitNotFoundError, systemd.UnitMaskedError, systemd.UnitRefusedError];
      for (const [index, name] of names.entries()) {
        const service = new systemd.Service(manager, name);
        await fails(service.kill('SIGCONT', { whom: 'control' }), systemd.ProgramFailedError);
        await fails(service.stop({ jobMode: 'lenient' }), systemd.ProgramFailedError);
        await fails(service.logLevel(), systemd.ProgramFailedError);
        await fails(service.clean(['state']), classes[index]);
        await fails(service.start(), classes[index]);
        await service.stop();
      }
      await fails(new systemd.Service(manager, 'gone.service').kill('SIGCONT'), systemd.UnitNotFoundError);
    `,
  },
  {
    outcome:
      'wait() resolves when the unit has stopped, also when its program failed',
    distributions: [DEBIAN],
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
      'wait() is unknown to a systemd before 263, and rejects with ProgramFailedError',
    distributions: [UBUNTU],
    running: RUNNER_MANAGER,
    files: [],
    module: `
      await assert.rejects(new systemd.Unit(manager, 'nope.service').wait(), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.match(error.stderr, /Unknown command verb/);
        return true;
      });
    `,
  },
  {
    outcome:
      'setProperties() changes a service that runs, and a reload keeps each value and each reset, with `runtime` and without it',
    distributions: DISTRIBUTIONS,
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
    distributions: DISTRIBUTIONS,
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
      'setProperties() rejects with the words of systemd, and then changes nothing',
    distributions: DISTRIBUTIONS,
    running: SYSTEM_MANAGER,
    files: [
      { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
    ],
    module: `
      const service = new systemd.Service(manager, 'a.service');
      await service.start();
      await assert.rejects(service.setProperties({ CPUWeight: 50, MemoryMax: 0 }), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.match(error.stderr, /Value specified in MemoryMax is out of range/);
        assert.equal(error.message, 'systemctl exited with code 1. Its words are in stderr, and they can quote the values');
        return true;
      });
      assert.deepEqual(await service.show(['CPUWeight', 'DropInPaths']), { CPUWeight: '[not set]', DropInPaths: '' });
      await assert.rejects(service.setProperties({}), { stderr: /Too few arguments/ });
      await rm(folder + '/a.service');
      await manager.reload();
      assert.deepEqual(await service.state(), { loadState: 'not-found', activeState: 'active' });
      await assert.rejects(service.setProperties({ CPUWeight: 50 }), systemd.UnitNotFoundError);
    `,
  },
  {
    outcome:
      'a signal that ends set-property: an ExitError that has nothing of the stderr, which can quote a value',
    distributions: DISTRIBUTIONS,
    running: RUNNER_MANAGER,
    files: [],
    module: `
      import { mkdir } from 'node:fs/promises';
      import { inspect } from 'node:util';
      import { ExitError } from '@zukhruf/process';
      await mkdir('/tmp/bin');
      await writeFile('/tmp/bin/systemctl', '#!/bin/sh\\necho hunter2 >&2\\nkill -KILL $$\\n', { mode: 0o755 });
      const killed = new systemd.Manager(['--user'], { ...options, env: { ...process.env, PATH: '/tmp/bin:' + process.env.PATH } });
      await assert.rejects(new systemd.Service(killed, 'a.service').setProperties({ Description: 'hunter2' }), (error) => {
        assert.ok(error instanceof ExitError, error);
        assert.deepEqual(error.end, { signal: 'SIGKILL' });
        assert.doesNotMatch(inspect(error, { depth: Infinity, showHidden: true }), /hunter2/);
        return true;
      });
    `,
  },
  {
    outcome: 'resetFailed() of a unit that failed makes it inactive',
    distributions: DISTRIBUTIONS,
    running: RUNNER_MANAGER,
    files: [
      {
        name: 'fails.service',
        text: '[Service]\nType=oneshot\nExecStart=false\n',
      },
    ],
    module: `
      const unit = new systemd.Unit(manager, 'fails.service');
      await assert.rejects(unit.start(), systemd.ProgramFailedError);
      assert.equal((await unit.state()).activeState, 'failed');
      await unit.resetFailed();
      assert.equal((await unit.state()).activeState, 'inactive');
    `,
  },
  {
    outcome:
      'show() gives each property with its lines, related() the names of a relation, also an escaped one, and cat() the text of the file',
    distributions: DISTRIBUTIONS,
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
  {
    outcome:
      'a slice and a scope send a key of another unit type that their argument hides, and systemd names it, and a key of no unit file of the type is a RangeError',
    distributions: DISTRIBUTIONS,
    running: RUNNER_MANAGER,
    files: [{ name: 'a.slice', text: '[Unit]\nDescription=before\n' }],
    module: `
      const slice = new systemd.Slice(manager, 'a.slice');
      const scope = new systemd.Scope(manager, 'init.scope');
      for (const [unit, section] of [[slice, 'Slice'], [scope, 'Scope']]) {
        await assert.rejects(unit.setProperties({ Description: 'after', RestrictNetworkInterfaces: ['eth0'] }, { runtime: true }), { name: 'ProgramFailedError', stderr: /Unknown assignment: RestrictNetworkInterfaces=eth0/ });
        await assert.rejects(unit.setProperties({ User: 'nobody' }, { runtime: true }), new RangeError('[' + section + '] has no key User'));
      }
      assert.deepEqual(await slice.show(['Description']), { Description: 'before' });
    `,
  },
  {
    outcome:
      'a user reads the state of a unit of the system manager, and cannot start it',
    distributions: DISTRIBUTIONS,
    running: RUNNER_MANAGER,
    files: [],
    module: `
      const target = new systemd.Unit(other, 'multi-user.target');
      assert.deepEqual(await target.state(), { loadState: 'loaded', activeState: 'active', subState: 'active', unitFileState: 'static' });
      assert.deepEqual(await new systemd.Unit(other, 'nope.service').state(), { loadState: 'not-found', activeState: 'inactive' });
      await assert.rejects(target.start(), systemd.PermissionDeniedError);
    `,
  },
  {
    outcome: 'a handle works on the manager of another user',
    distributions: DISTRIBUTIONS,
    running: SYSTEM_MANAGER,
    files: [],
    module: `
      const runner = new systemd.Manager(['--user', '--machine=runner@.host'], options);
      const target = new systemd.Unit(runner, 'paths.target');
      await target.stop();
      assert.equal((await target.state()).activeState, 'inactive');
      await target.start();
      assert.equal((await target.state()).activeState, 'active');
    `,
  },
];

void test.each(
  OUTCOMES.flatMap(({ distributions, ...row }) =>
    distributions.map((distribution) => ({ ...row, distribution })),
  ),
  ({ outcome, running, files, module, distribution }) =>
    test(`${outcome}, on systemd ${distribution.release}`, (t) =>
      proveOnMachine(
        distribution,
        { running, files, module: prelude(running) + module },
        t.signal,
      )),
);

void test.each(
  [
    { name: 'worker@.service' },
    { name: 'a b.service' },
    { name: '@x.service' },
    { name: '.service' },
    { name: '*.service' },
    { name: `${'a'.repeat(248)}.service` },
  ] satisfies { name: UnitName }[],
  ({ name }) =>
    test(`a handle refuses the name ${name.slice(0, 20)} (${name.length} characters)`, () => {
      const manager = new Manager(['--user'], { env: {}, clock: globalThis });
      assert.throws(() => new Unit(manager, name), RangeError);
    }),
);

void test.each(
  [
    { name: '-.mount' },
    { name: 'worker@a-b.service' },
    { name: 'worker@a@b.service' },
    { name: 'a\\x20b.service' },
    { name: `${'a'.repeat(247)}.service` },
  ] satisfies { name: UnitName }[],
  ({ name }) =>
    test(`a handle takes the name ${name.slice(0, 20)} (${name.length} characters)`, () => {
      const manager = new Manager(['--user'], { env: {}, clock: globalThis });
      assert.equal(new Unit(manager, name).name, name);
    }),
);

/** A manager whose `systemctl` is this program, with its `#!` line. */
async function standIn(program: string) {
  const folder = await new TemporaryFiles().directory('systemctl-', {
    files: { systemctl: program },
  });
  await chmod(join(folder.path, 'systemctl'), 0o755);
  return {
    folder: folder.path,
    manager: new Manager(['--system'], {
      env: { PATH: folder.path },
      clock: globalThis,
    }),
    [Symbol.asyncDispose]: () => folder[Symbol.asyncDispose](),
  };
}

const NODE = `#!${process.execPath}\n`;

/** Prints each property that the call asks for, as `systemctl show` does. */
function printing(properties: Readonly<Record<string, string>>): string {
  return `${NODE}
    const shown = ${JSON.stringify(properties)};
    const asked = process.argv.find((word) => word.startsWith('--property=')).slice('--property='.length).split(',');
    for (const [name, value] of Object.entries(shown)) if (asked.includes(name)) console.log(name + '=' + value);
  `;
}

const SHOWN = {
  LoadState: 'loaded',
  LoadError: '',
  ActiveState: 'active',
  SubState: 'running',
  UnitFileState: 'static',
  Result: 'success',
  MainPID: '1',
  ExecMainCode: '0',
  ExecMainStatus: '0',
  NextElapseUSecRealtime: '',
  NextElapseUSecMonotonic: '',
  LastTriggerUSec: '',
  WantedBy: '',
};

void test.each(
  [
    {
      message: 'systemctl gave an unknown value for LoadState',
      printed: { LoadState: 'hunter2' },
      ask: (manager) => new Unit(manager, 'a.service').state(),
    },
    {
      message: 'systemctl gave no value for ActiveState',
      printed: { ActiveState: '' },
      ask: (manager) => new Unit(manager, 'a.service').state(),
    },
    {
      message: 'systemctl gave an unknown value for UnitFileState',
      printed: { UnitFileState: 'hunter2' },
      ask: (manager) => new Unit(manager, 'a.service').state(),
    },
    {
      message: 'systemctl gave an unknown value for ExecMainStatus',
      printed: { ExecMainCode: '2', ExecMainStatus: '1337' },
      ask: (manager) => new Service(manager, 'a.service').state(),
    },
    {
      message: 'systemctl gave an unknown value for NextElapseUSecMonotonic',
      printed: { SubState: 'waiting', NextElapseUSecMonotonic: 'hunter2' },
      ask: (manager) => new Timer(manager, 'a.timer').state(),
    },
    {
      message:
        'systemctl show gave a word in WantedBy that is not the name of a unit',
      printed: { WantedBy: 'hunter2' },
      ask: (manager) => new Unit(manager, 'a.service').related('WantedBy'),
    },
  ] satisfies {
    message: string;
    printed: Partial<typeof SHOWN>;
    ask: (manager: Manager) => Promise<unknown>;
  }[],
  ({ message, printed, ask }) =>
    test(`the error for what systemctl printed has no value: ${message}`, async () => {
      // Arrange
      await using machine = await standIn(printing({ ...SHOWN, ...printed }));

      // Act and assert
      await assert.rejects(ask(machine.manager), { name: 'Error', message });
    }),
);

void test.each(
  [
    {
      outcome: 'a unit keeps the lines of a value, also an empty one',
      printed: { WantedBy: 'one\n\ntwo=2\n', MainPID: '1' },
      ask: (manager) =>
        new Service(manager, 'a.service').show(['WantedBy', 'MainPID']),
      expected: { WantedBy: 'one\n\ntwo=2\n', MainPID: '1' },
    },
    {
      outcome: 'a manager keeps the lines of a value, also an empty one',
      printed: { Environment: 'one\n\ntwo=2\n', Version: '263' },
      ask: (manager) => manager.show(['Environment', 'Version']),
      expected: { Environment: 'one\n\ntwo=2\n', Version: '263' },
    },
    {
      outcome:
        'an escaped name of a relation, with no quotes and one backslash',
      printed: { WantedBy: 'a.target "b@my\\\\x2ddata.service" -.slice' },
      ask: (manager) => new Unit(manager, 'a.service').related('WantedBy'),
      expected: ['a.target', 'b@my\\x2ddata.service', '-.slice'],
    },
    {
      outcome:
        'no path of a mount that has a newline, for which systemctl prints [unprintable]',
      printed: { What: 'tmpfs', Where: '[unprintable]', SubState: 'mounted' },
      ask: (manager) => new Mount(manager, 'a.mount').state(),
      expected: {
        loadState: 'loaded',
        activeState: 'active',
        subState: 'mounted',
        unitFileState: 'static',
        result: 'success',
        what: 'tmpfs',
        where: undefined,
      },
    },
    {
      outcome: 'no source of a mount that has a newline',
      printed: { What: '[unprintable]', Where: '/a', SubState: 'mounted' },
      ask: (manager) => new Mount(manager, 'a.mount').state(),
      expected: {
        loadState: 'loaded',
        activeState: 'active',
        subState: 'mounted',
        unitFileState: 'static',
        result: 'success',
        what: undefined,
        where: '/a',
      },
    },
    {
      outcome: 'the path in sysfs of a device that is there',
      printed: {
        SubState: 'plugged',
        SysFSPath: '/sys/devices/virtual/block/loop0',
      },
      ask: (manager) => new Device(manager, 'dev-loop0.device').state(),
      expected: {
        loadState: 'loaded',
        activeState: 'active',
        subState: 'plugged',
        unitFileState: 'static',
        sysfsPath: '/sys/devices/virtual/block/loop0',
      },
    },
    {
      outcome: 'the number of signal 64, the last realtime one',
      printed: { ExecMainCode: '2', ExecMainStatus: '64' },
      ask: (manager) => lastExit(manager),
      expected: { signal: 'RTMIN+30' },
    },
    {
      outcome: 'the number of signal 32, which has no name',
      printed: { ExecMainCode: '2', ExecMainStatus: '32' },
      ask: (manager) => lastExit(manager),
      expected: { signal: 32 },
    },
    {
      outcome: 'the number of signal 33, which has no name',
      printed: { ExecMainCode: '3', ExecMainStatus: '33' },
      ask: (manager) => lastExit(manager),
      expected: { signal: 33 },
    },
  ] satisfies {
    outcome: string;
    printed: Readonly<Record<string, string>>;
    ask: (manager: Manager) => Promise<unknown>;
    expected: unknown;
  }[],
  ({ outcome, printed, ask, expected }) =>
    test(`what systemctl printed is read as it is: ${outcome}`, async () => {
      await using machine = await standIn(printing({ ...SHOWN, ...printed }));
      assert.deepEqual(await ask(machine.manager), expected);
    }),
);

async function lastExit(manager: Manager): Promise<unknown> {
  const state = await new Service(manager, 'a.service').state();
  assert.equal(state.loadState, 'loaded');
  return state.lastExit;
}

const EXIT = {
  program: 'systemctl',
  args: [],
  exitCode: 1,
  stdout: 'hunter2',
} as const;

void test.each(
  [
    {
      message: 'systemctl has no unit a.service',
      make: (stderr) => new UnitNotFoundError({ ...EXIT, stderr }, 'a.service'),
    },
    {
      message: 'systemctl finds a mask on a.service',
      make: (stderr) => new UnitMaskedError({ ...EXIT, stderr }, 'a.service'),
    },
    {
      message: 'systemctl finds that the manager refuses a.service',
      make: (stderr) =>
        new UnitRefusedError({ ...EXIT, stderr }, 'a.service', 'hunter2'),
    },
  ] satisfies { message: string; make: (stderr: string) => Error }[],
  ({ message, make }) =>
    test(`"${message}" ends with the words of stderr, and with nothing when there are none`, () => {
      assert.equal(make('No such unit\n').message, `${message}: No such unit`);
      assert.equal(make('').message, message);
      assert.equal(make(' \n').message, message);
    }),
);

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
      stderr:
        'Failed to connect to system scope bus via machine transport: Permission denied\nFailed to start a.service: Transport endpoint is not connected',
      type: PermissionDeniedError,
    },
    {
      stderr:
        'Failed to connect to user scope bus via local transport: Operation not permitted (consider using --machine=<user>@.host --user to connect to bus of other user)',
      type: PermissionDeniedError,
    },
    {
      stderr: 'Failed to look up /x: Permission denied',
      type: ProgramFailedError,
    },
  ],
  ({ stderr, type }) =>
    test(`"${stderr.slice(0, 60)}" on stderr is a ${type.name}`, async () => {
      // Arrange
      await using machine = await standIn(`${NODE}
        if (process.argv.includes('--property=Version')) console.log('Version=263');
        else {
          console.error(${JSON.stringify(stderr)});
          process.exitCode = 1;
        }
      `);

      // Act and assert
      await assert.rejects(machine.manager.reload(), type);
    }),
);

const VERBS = {
  definition: [
    (service) => service.start(),
    (service) => service.restart(),
    (service) => service.tryRestart(),
    (service) => service.reloadOrRestart(),
    (service) => service.tryReloadOrRestart(),
    (service) => service.reload(),
    (service) => service.isolate(),
    (service) => service.clean(['state']),
    (service) => service.bind('/x'),
    (service) => service.mountImage('/x.raw', '/x'),
    (service) => service.cat(),
    (service) => service.freeze(),
    (service) => service.thaw(),
    (service) => service.setProperties({ MemoryMax: '1M' }),
  ],
  memory: [
    (service) => service.stop(),
    (service) => service.kill('SIGTERM'),
    (service) => service.resetFailed(),
    (service) => service.logLevel(),
    (service) => service.setLogLevel('info'),
    (service) => service.logTarget(),
    (service) => service.setLogTarget('journal'),
  ],
  nothing: [(service) => service.wait()],
} satisfies Record<
  string,
  ((
    service: Service<readonly [runtimeScope: '--system']>,
  ) => Promise<unknown>)[]
>;

void test.each(
  [
    {
      printed: { LoadState: 'not-found', ActiveState: 'inactive' },
      classes: {
        definition: UnitNotFoundError,
        memory: UnitNotFoundError,
        nothing: ProgramFailedError,
      },
    },
    {
      printed: { LoadState: 'not-found', ActiveState: 'active' },
      classes: {
        definition: UnitNotFoundError,
        memory: ProgramFailedError,
        nothing: ProgramFailedError,
      },
    },
    {
      printed: { LoadState: 'masked', ActiveState: 'inactive' },
      classes: {
        definition: UnitMaskedError,
        memory: ProgramFailedError,
        nothing: ProgramFailedError,
      },
    },
    {
      printed: { LoadState: 'error', ActiveState: 'inactive' },
      classes: {
        definition: UnitRefusedError,
        memory: ProgramFailedError,
        nothing: ProgramFailedError,
      },
    },
  ] as const,
  ({ printed, classes }) =>
    test(`each verb that fails on a unit that is ${printed.LoadState} and ${printed.ActiveState} rejects with the class for what the verb needs`, async () => {
      // Arrange
      const { LoadState, ActiveState } = printed;
      await using machine = await standIn(`#!/bin/sh
        case "$*" in
          *' --property=Version') echo Version=263 ;;
          *' show '*) printf '%s\\n' LoadState=${LoadState} ActiveState=${ActiveState} ;;
          *) echo no >&2; exit 1 ;;
        esac
      `);
      const service = new Service(machine.manager, 'a.service');

      // Act
      const reasons = (verbs: (typeof VERBS)[keyof typeof VERBS]) =>
        Promise.all(verbs.map((verb) => rejectedClass(verb(service))));
      const actual = {
        definition: await reasons(VERBS.definition),
        memory: await reasons(VERBS.memory),
        nothing: await reasons(VERBS.nothing),
      };

      // Assert
      assert.deepEqual(actual, {
        definition: VERBS.definition.map(() => classes.definition),
        memory: VERBS.memory.map(() => classes.memory),
        nothing: VERBS.nothing.map(() => classes.nothing),
      });
    }),
);
async function rejectedClass(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    return Error.isError(error) ? error.constructor : error;
  }
  return 'resolved';
}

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

void test('an abort ends the question about the unit after a verb that failed', async (t) => {
  // Arrange
  await using machine = await standIn(`${NODE}
    if (process.argv.includes('--property=Version')) console.log('Version=263');
    else if (process.argv.includes('show')) {
      require('node:fs').writeFileSync(__dirname + '/asked', '');
      // It ends with no answer, so an abort that does not reach it gives another error than its reason.
      setTimeout(() => {}, 20_000);
    } else {
      console.error('no');
      process.exitCode = 1;
    }
  `);
  const reason = new Error('stop');
  const controller = new AbortController();
  const unit = new Unit(machine.manager, 'a.service');

  // Act
  const ended = assert.rejects(
    unit.start({ signal: controller.signal }),
    (error) => error === reason,
  );
  await waitFor(() => access(join(machine.folder, 'asked')), {
    signal: t.signal,
  });
  controller.abort(reason);

  // Assert
  await ended;
});

void test('a job option that systemctl refuses or ignores for a verb does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const unit = new Unit(new Manager(['--user'], options), 'a.service');
  const remote = new Manager(['--system', '--host=db1'], options);
  const container = new Manager(['--system', '--machine=web'], options);
  const capsule = new Manager(['--capsule=x'], options);
  const mount = new Mount(unit.manager, 'a.mount');
  const swap = new Swap(unit.manager, 'a.swap');
  const refused = [
    // @ts-expect-error "--job-mode=triggering is only valid for stop."
    () => unit.start({ jobMode: 'triggering' }),
    // @ts-expect-error "--wait may not be combined with --no-block."
    () => unit.start({ wait: true, noBlock: true }),
    // @ts-expect-error "Isolate is only valid for start."
    () => unit.restart({ jobMode: 'isolate' }),
    // @ts-expect-error "--job-mode=restart-dependencies is only valid for start."
    () => unit.tryRestart({ jobMode: 'restart-dependencies' }),
    // @ts-expect-error "--job-mode=triggering is only valid for stop."
    () => unit.reloadOrRestart({ jobMode: 'triggering' }),
    // @ts-expect-error "Isolate is only valid for start."
    () => unit.tryReloadOrRestart({ jobMode: 'isolate' }),
    // @ts-expect-error "--job-mode=restart-dependencies is only valid for start."
    () => unit.stop({ jobMode: 'restart-dependencies' }),
    // @ts-expect-error systemctl ignores the mode, also one that does not exist
    () => unit.isolate({ jobMode: 'fail' }),
    // @ts-expect-error "Cannot remotely cat units."
    () => new Unit(remote, 'a.service').cat(),
    // @ts-expect-error "Cannot remotely cat units."
    () => new Unit(container, 'a.service').cat(),
    // @ts-expect-error "Cannot remotely cat units."
    () => new Unit(capsule, 'a.service').cat(),
    // @ts-expect-error "mount units have no main processes"
    () => mount.kill('SIGTERM', { whom: 'main' }),
    // @ts-expect-error "Killing by subgroup is only available for units with control group delegation enabled."
    () => mount.kill('SIGTERM', { whom: 'cgroup', subgroup: '/x' }),
    // @ts-expect-error "swap units have no main processes"
    () => swap.kill('SIGTERM', { whom: 'main' }),
    // @ts-expect-error "Killing by subgroup is only available for units with control group delegation enabled."
    () => swap.kill('SIGTERM', { whom: 'cgroup', subgroup: '/x' }),
  ];
  assert.equal(refused.length, 15);
});

void test.each(
  [
    {
      what: 'the values and the resets of a service, for now',
      call: (manager) =>
        new Service(manager, 'a.service').setProperties(
          {
            Markers: ['+needs-restart', '-needs-reload'],
            MemoryMax: '64M',
            CPUWeight: { reset: true },
            IPAddressAllow: { reset: true, then: ['10.0.0.1', 'localhost'] },
            Description: 'a 100% %h',
          },
          { runtime: true },
        ),
      args: [
        'set-property',
        '--runtime',
        '--',
        'a.service',
        'Description=a 100% %h',
        'CPUWeight=',
        'IPAddressAllow=',
        'IPAddressAllow=10.0.0.1',
        'IPAddressAllow=localhost',
        'MemoryMax=64M',
        'Markers=+needs-restart -needs-reload',
      ],
    },
    {
      what: 'one marker of a socket, to stay',
      call: (manager) =>
        new Socket(manager, 'a.socket').setProperties({
          Markers: 'needs-restart',
        }),
      args: ['set-property', '--', 'a.socket', 'Markers=needs-restart'],
    },
    {
      what: 'a key of a slice that a socket does not have',
      call: (manager) =>
        new Slice(manager, 'a.slice').setProperties({ ManagedOOMSwap: 'kill' }),
      args: ['set-property', '--', 'a.slice', 'ManagedOOMSwap=kill'],
    },
    {
      what: 'a key of a scope that a socket does not have',
      call: (manager) =>
        new Scope(manager, 'a.scope').setProperties({ OOMRules: ['a', 'b'] }),
      args: ['set-property', '--', 'a.scope', 'OOMRules=a b'],
    },
    {
      what: 'the description and the markers of a timer, for now',
      call: (manager) =>
        new Timer(manager, 'a.timer').setProperties(
          {
            Markers: ['+needs-restart', '-needs-reload'],
            Description: '5% %h',
          },
          { runtime: true },
        ),
      args: [
        'set-property',
        '--runtime',
        '--',
        'a.timer',
        'Description=5% %h',
        'Markers=+needs-restart -needs-reload',
      ],
    },
    {
      what: 'the reset of the description of a device, to stay',
      call: (manager) =>
        new Device(manager, 'a.device').setProperties({
          Description: { reset: true },
        }),
      args: ['set-property', '--', 'a.device', 'Description='],
    },
    {
      what: 'the description and a marker of a unit whose type the caller does not know, for now',
      call: (manager) =>
        new Unit(manager, 'a.service').setProperties(
          { Markers: 'needs-reload', Description: 'words' },
          { runtime: true },
        ),
      args: [
        'set-property',
        '--runtime',
        '--',
        'a.service',
        'Description=words',
        'Markers=needs-reload',
      ],
    },
  ] satisfies {
    what: string;
    call: (manager: Manager) => Promise<void>;
    args: string[];
  }[],
  ({ what, call, args }) =>
    test(`setProperties() gives systemctl ${what}`, async () => {
      // Arrange: it prints what it gets, because the `args` of the error have no value.
      await using machine = await standIn(`${NODE}
        console.log(process.argv.slice(2).join('\\n'));
        process.exitCode = 1;
      `);

      // Act and assert
      await assert.rejects(call(machine.manager), (error) => {
        assert.ok(error instanceof ProgramFailedError);
        assert.deepEqual(error.stdout.trimEnd().split('\n').slice(3), args);
        return true;
      });
    }),
);

const RESET = { reset: true } as const;

/** Values of a key, and its reset when its type has one: without it the row does not compile. */
type LiveValues<V> = typeof RESET extends V
  ? readonly [V, ...V[], typeof RESET]
  : readonly [V, ...V[]];

/** What systemctl answers for the values of a key. */
type LiveRow<V> =
  | { taken: LiveValues<V>; only263?: never; says259?: never }
  /** systemd 259 refuses the values of `only263`, with these words. */
  | { taken?: LiveValues<V>; only263: LiveValues<V>; says259: string };

/** A row for each key of the argument of a `setProperties()`: without one of them the table does not compile. */
type LiveRows<P> = {
  [K in keyof P]-?: LiveRow<Exclude<P[K], undefined>>;
};
type LiveArgument<H extends { setProperties: (...args: never) => unknown }> =
  Parameters<H['setProperties']>[0];

type LiveKey =
  | keyof LiveProperties<SystemConnection>
  | keyof LiveInterfaces
  | keyof LiveManagedOOM;

/** The rows of a handle: one for each key that its `setProperties()` takes, and none for a key of the other handles. A spread of rows gets no check for a key too many, so the type says it. */
type LiveTable<H extends { setProperties: (...args: never) => unknown }> =
  LiveRows<LiveArgument<H>> & {
    [K in Exclude<LiveKey, keyof LiveArgument<H>>]?: never;
  };

const UNIT_ROWS: LiveRows<LiveUnitProperties> = {
  Description: { taken: ['words', RESET] },
  Markers: {
    taken: ['needs-restart', ['+needs-reload'], ['-needs-reload']],
    only263: ['needs-start', ['+needs-stop'], ['-needs-stop']],
    says259: 'Unknown marker "',
  },
};

const LIMIT_ROWS: LiveRows<LiveProperties<SystemConnection>> = {
  ...UNIT_ROWS,
  AllowedCPUs: { taken: [['0-3'], RESET] },
  StartupAllowedCPUs: { taken: [['0-3'], RESET] },
  AllowedMemoryNodes: { taken: [['0-0'], RESET] },
  StartupAllowedMemoryNodes: { taken: [['0-0'], RESET] },
  CPUSetPartition: {
    only263: ['member', RESET],
    says259: 'Unknown assignment: CPUSetPartition=',
  },
  CPUWeight: { taken: [50, 'idle', RESET] },
  StartupCPUWeight: { taken: [50, RESET] },
  CPUQuota: { taken: ['90%', RESET] },
  CPUQuotaPeriodSec: { taken: [0.1, RESET] },
  MemoryAccounting: { taken: [true] },
  MemoryMin: { taken: ['1M', RESET] },
  MemoryLow: { taken: ['1M', RESET] },
  MemoryHigh: { taken: ['8G', 'infinity', RESET] },
  MemoryMax: { taken: ['8G', 'infinity', RESET] },
  MemorySwapMax: { taken: ['8G', RESET] },
  MemoryZSwapMax: { taken: ['8G', RESET] },
  MemoryZSwapWriteback: { taken: [true] },
  DeviceAllow: { taken: [[{ device: '/dev/null', access: 'rw' }], RESET] },
  DevicePolicy: { taken: ['auto'] },
  IOAccounting: { taken: [true] },
  IOWeight: { taken: [50, RESET] },
  StartupIOWeight: { taken: [50, RESET] },
  IODeviceWeight: { taken: [[{ device: '/dev/null', value: 50 }], RESET] },
  IOReadBandwidthMax: {
    taken: [[{ device: '/dev/null', value: '1M' }], RESET],
  },
  IOWriteBandwidthMax: {
    taken: [[{ device: '/dev/null', value: '1M' }], RESET],
  },
  IOReadIOPSMax: { taken: [[{ device: '/dev/null', value: 1000 }], RESET] },
  IOWriteIOPSMax: { taken: [[{ device: '/dev/null', value: 1000 }], RESET] },
  IODeviceLatencyTargetSec: {
    taken: [[{ device: '/dev/null', value: 1 }], RESET],
  },
  TasksAccounting: { taken: [true] },
  TasksMax: { taken: [4000, RESET] },
  DisableControllers: { taken: [['io'], RESET] },
  IPAccounting: { taken: [true] },
  IPAddressAllow: { taken: [['10.9.0.0/16'], RESET] },
  IPAddressDeny: { taken: [['10.8.0.0/16'], RESET] },
  ManagedOOMPreference: { taken: ['avoid'] },
  SocketBindAllow: {
    taken: [[{ family: 'ipv4', protocol: 'tcp', ports: 80 }], RESET],
  },
  SocketBindDeny: {
    taken: [[{ family: 'ipv4', protocol: 'tcp', ports: 81 }], RESET],
  },
  NFTSet: {
    taken: [
      [{ source: 'cgroup', family: 'inet', table: 't', set: 's' }],
      RESET,
    ],
  },
  BindNetworkInterface: {
    only263: ['eth0', RESET],
    says259: 'Unknown assignment: BindNetworkInterface=',
  },
};

const INTERFACE_ROWS: LiveRows<LiveInterfaces> = {
  RestrictNetworkInterfaces: { taken: [['eth0'], { deny: ['lo'] }, RESET] },
};

const OOM_ROWS: LiveRows<LiveManagedOOM> = {
  ManagedOOMSwap: { taken: ['auto'] },
  ManagedOOMMemoryPressure: { taken: ['auto'] },
  ManagedOOMMemoryPressureLimit: { taken: ['50%'] },
  ManagedOOMMemoryPressureDurationSec: { taken: [5, RESET] },
  OOMRules: {
    only263: [['a'], RESET],
    says259: 'Unknown assignment: OOMRules=',
  },
};

const STARTED = 'await unit.start();';

// Each handle with setProperties(). systemd starts no mount, no swap and no automount in a container, and has no device there. It changes one that is loaded.
void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    [
      {
        handle: 'Service',
        name: 'a.service',
        files: [
          { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
        ],
        start: STARTED,
        rows: {
          ...LIMIT_ROWS,
          ...INTERFACE_ROWS,
          ...OOM_ROWS,
        } satisfies LiveTable<Service<SystemConnection>>,
      },
      {
        handle: 'Socket',
        name: 'a.socket',
        files: [
          { name: 'a.socket', text: '[Socket]\nListenStream=127.0.0.1:7004\n' },
          { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
        ],
        start: STARTED,
        rows: {
          ...LIMIT_ROWS,
          ...INTERFACE_ROWS,
        } satisfies LiveTable<Socket<SystemConnection>>,
      },
      {
        handle: 'Mount',
        name: 'mnt-a.mount',
        files: [
          {
            name: 'mnt-a.mount',
            text: '[Mount]\nWhat=/dev/x\nWhere=/mnt/a\nType=ext4\n',
          },
        ],
        start: '',
        rows: {
          ...LIMIT_ROWS,
          ...INTERFACE_ROWS,
        } satisfies LiveTable<Mount<SystemConnection>>,
      },
      {
        handle: 'Swap',
        name: 'var-a.swap',
        files: [{ name: 'var-a.swap', text: '[Swap]\nWhat=/var/a\n' }],
        start: '',
        rows: UNIT_ROWS satisfies LiveTable<Swap<SystemConnection>>,
      },
      {
        handle: 'Slice',
        name: 'a.slice',
        files: [{ name: 'a.slice', text: '[Slice]\n' }],
        start: STARTED,
        rows: {
          ...LIMIT_ROWS,
          ...OOM_ROWS,
        } satisfies LiveTable<Slice<SystemConnection>>,
      },
      {
        handle: 'Scope',
        name: 'a.scope',
        files: [],
        start: `
          const { spawn } = process.getBuiltinModule('node:child_process');
          spawn('systemd-run', ['--scope', '--quiet', '--unit=a.scope', 'sleep', 'infinity'], { stdio: 'ignore', detached: true }).unref();
          await waitForState(unit, { subState: 'running' });
        `,
        rows: {
          ...LIMIT_ROWS,
          ...OOM_ROWS,
        } satisfies LiveTable<Scope<SystemConnection>>,
      },
      {
        handle: 'Timer',
        name: 'a.timer',
        files: [
          { name: 'a.timer', text: '[Timer]\nOnCalendar=2099-01-01\n' },
          { name: 'a.service', text: '[Service]\nExecStart=true\n' },
        ],
        start: STARTED,
        rows: UNIT_ROWS satisfies LiveTable<Timer<SystemConnection>>,
      },
      {
        handle: 'PathUnit',
        name: 'a.path',
        files: [
          { name: 'a.path', text: '[Path]\nPathExists=/nope\n' },
          { name: 'a.service', text: '[Service]\nExecStart=true\n' },
        ],
        start: STARTED,
        rows: UNIT_ROWS satisfies LiveTable<PathUnit<SystemConnection>>,
      },
      {
        handle: 'Target',
        name: 'a.target',
        files: [{ name: 'a.target', text: '[Unit]\nDescription=a\n' }],
        start: STARTED,
        rows: UNIT_ROWS satisfies LiveTable<Target<SystemConnection>>,
      },
      {
        handle: 'Automount',
        name: 'mnt-a.automount',
        files: [
          { name: 'mnt-a.automount', text: '[Automount]\nWhere=/mnt/a\n' },
          {
            name: 'mnt-a.mount',
            text: '[Mount]\nWhat=tmpfs\nWhere=/mnt/a\nType=tmpfs\n',
          },
        ],
        start: '',
        rows: UNIT_ROWS satisfies LiveTable<Automount<SystemConnection>>,
      },
      {
        handle: 'Device',
        name: 'dev-sdb1.device',
        files: [],
        start: '',
        rows: UNIT_ROWS satisfies LiveTable<Device<SystemConnection>>,
      },
      {
        handle: 'Unit',
        name: 'a.service',
        files: [
          { name: 'a.service', text: '[Service]\nExecStart=sleep infinity\n' },
        ],
        start: STARTED,
        rows: UNIT_ROWS satisfies LiveTable<
          Unit<'a.service', SystemConnection>
        >,
      },
    ].map((row) => ({ ...row, distribution })),
  ),
  ({ distribution, handle, name, files, start, rows }) =>
    test(`systemctl takes each key that the type of ${handle}.setProperties() has, on systemd ${distribution.release}`, (t) =>
      proveOnMachine(
        distribution,
        {
          running: SYSTEM_MANAGER,
          files,
          module: `
            const unit = new systemd.${handle}(manager, '${name}');
            const rows = ${JSON.stringify(rows)};
            ${start}
            const wrong = [];
            const ask = async (key, values, refusal) => {
              for (const value of values) {
                const answer = await unit.setProperties({ [key]: value }, { runtime: true }).then(() => 'taken', (error) => String(error.stderr ?? error));
                if (refusal === undefined ? answer !== 'taken' : !answer.includes(refusal)) wrong.push({ key, value, answer });
              }
            };
            for (const [key, { taken = [], only263 = [], says259 }] of Object.entries(rows)) {
              await ask(key, taken);
              await ask(key, only263, ${distribution.release} === 263 ? undefined : says259);
            }
            // systemd keeps each property that it takes in a drop-in, but for a marker. The name of the file can have USec for the Sec of the key.
            const { DropInPaths } = await unit.show(['DropInPaths']);
            const kept = Object.entries(rows).filter(([key, { taken }]) => key !== 'Markers' && (taken !== undefined || ${distribution.release} === 263));
            for (const [key] of kept) {
              if (!new RegExp('/50-' + key.replace(/Sec$/, 'U?Sec') + '[.]conf').test(DropInPaths)) wrong.push({ key, answer: 'no file has it' });
            }
            assert.deepEqual(wrong, []);
          `,
        },
        t.signal,
      )),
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
      what: 'set-property of a caller with no "--" has the name of each property',
      program: 'systemctl',
      args: ['--user', 'set-property', 'a.service', 'Description=hunter2'],
      kept: ['--user', 'set-property', 'a.service', 'Description'],
    },
    {
      what: 'set-environment has the name of each variable, also of one that looks like an option',
      program: 'systemctl',
      args: ['--user', 'set-environment', '--', 'A=hunter2', '-B=hunter2=x'],
      kept: ['--user', 'set-environment', '--', 'A', '-B'],
    },
    {
      what: 'unset-environment has the name of each variable, also of one with a value',
      program: 'systemctl',
      args: ['--user', 'unset-environment', '--', 'A=hunter2\nhunter2', 'B'],
      kept: ['--user', 'unset-environment', '--', 'A', 'B'],
    },
    {
      what: 'systemd-analyze condition has the name of each check',
      program: 'systemd-analyze',
      args: [
        '--no-pager',
        'condition',
        '--',
        'ConditionEnvironment=TOKEN=hunter2',
        'AssertHost=|!hunter2',
      ],
      kept: [
        '--no-pager',
        'condition',
        '--',
        'ConditionEnvironment',
        'AssertHost',
      ],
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
    {
      what: 'another verb has each argument, also one with a "="',
      program: 'systemctl',
      args: ['--user', 'show', '--property=Version', '--', 'a=b.service'],
      kept: ['--user', 'show', '--property=Version', '--', 'a=b.service'],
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

void test('setProperties() refuses a value that a reload would change before it calls systemctl, and names the section of the unit', async () => {
  const manager = new Manager(['--user'], { env: {}, clock: globalThis });
  const device = { device: '/dev/secret"', access: 'r' } as const;

  await assert.rejects(
    new Socket(manager, 'a.socket').setProperties({ DeviceAllow: [device] }),
    (error) => {
      assert.ok(error instanceof RangeError);
      assert.ok(error.message.startsWith('DeviceAllow of [Socket]: '));
      assert.doesNotMatch(error.message, /secret/);
      return true;
    },
  );
});

void test('setProperties() of a handle with no limits refuses a limit that its argument hides, before it calls systemctl', async () => {
  const manager = new Manager(['--user'], { env: {}, clock: globalThis });
  const limits: LiveProperties = { Description: 'a', MemoryMax: '64M' };

  for (const unit of [
    new Unit(manager, 'a.service'),
    new Swap(manager, 'a.swap'),
    new Timer(manager, 'a.timer'),
    new PathUnit(manager, 'a.path'),
    new Target(manager, 'a.target'),
    new Automount(manager, 'a.automount'),
    new Device(manager, 'a.device'),
  ])
    await assert.rejects(
      unit.setProperties(limits),
      new RangeError('[Unit] has no key MemoryMax'),
    );
});

void test('a limit of a Unit does not compile, also for the name of a service', () => {
  const options = { env: {}, clock: globalThis };
  const unit = new Unit(new Manager(['--system'], options), 'a.service');
  const refused = [
    // @ts-expect-error A limit is for the handle of the type, here `Service`.
    () => unit.setProperties({ MemoryMax: '64M' }),
    // @ts-expect-error The same for a key of a service, a socket and a mount.
    () => unit.setProperties({ RestrictNetworkInterfaces: ['eth0'] }),
    // @ts-expect-error The same for a key of a service, a slice and a scope.
    () => unit.setProperties({ ManagedOOMSwap: 'kill' }),
  ];
  assert.equal(refused.length, 3);
});

void test('a property that systemd refuses for each value, loses or does not reset does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const service = new Service(new Manager(['--user'], options), 'a.service');
  const system = new Service(new Manager(['--system'], options), 'a.service');
  const socket = new Socket(service.manager, 'a.socket');
  const set = {
    source: 'cgroup',
    family: 'inet',
    table: 't',
    set: 's',
  } as const;
  const taken = [
    () => system.setProperties({ IPAccounting: true, NFTSet: [set] }),
    // systemd 259 refuses the three.
    () =>
      service.setProperties({
        BindNetworkInterface: 'lo',
        CPUSetPartition: 'root',
        OOMRules: ['a'],
      }),
    () => service.setProperties({ CPUQuota: '50%' }),
  ];
  const refused = [
    // @ts-expect-error "Cannot set property Slice, or unknown property."
    () => service.setProperties({ Slice: 'a.slice' }),
    // @ts-expect-error After a reload, the percentage comes back in place of a later number.
    () => service.setProperties({ MemoryMax: '50%' }),
    // @ts-expect-error The same for the number of tasks.
    () => service.setProperties({ TasksMax: '50%' }),
    () =>
      service.setProperties({
        // @ts-expect-error The same after a reset.
        MemoryHigh: { reset: true, then: '50%' },
      }),
    // @ts-expect-error "Unknown assignment: StartupMemoryMax=1M"
    () => service.setProperties({ StartupMemoryMax: '1M' }),
    // @ts-expect-error "Cannot set property IPIngressFilterPath, or unknown property."
    () => service.setProperties({ IPIngressFilterPath: ['/x'] }),
    // @ts-expect-error "Cannot set property IPEgressFilterPath, or unknown property."
    () => service.setProperties({ IPEgressFilterPath: ['/x'] }),
    () =>
      // @ts-expect-error "Cannot set property BPFProgram, or unknown property."
      service.setProperties({ BPFProgram: [{ type: 'egress', path: '/x' }] }),
    // @ts-expect-error "Cannot set property CoredumpReceive, or unknown property."
    () => service.setProperties({ CoredumpReceive: true }),
    // @ts-expect-error "Cannot set property MemoryPressureWatch, or unknown property."
    () => service.setProperties({ MemoryPressureWatch: 'auto' }),
    // @ts-expect-error "Cannot set property CPUPressureThresholdUSec, or unknown property."
    () => service.setProperties({ CPUPressureThresholdSec: 1 }),
    // @ts-expect-error "Cannot set property Delegate, or unknown property."
    () => service.setProperties({ Delegate: true }),
    // @ts-expect-error systemd expands no specifier in an assignment.
    () => service.setProperties({ Description: specified`%n` }),
    () =>
      service.setProperties({
        // @ts-expect-error The same after a reset.
        Description: { reset: true, then: specified`%n` },
      }),
    // @ts-expect-error "Failed to parse IOAccounting= value ''"
    () => service.setProperties({ IOAccounting: { reset: true } }),
    // @ts-expect-error "Invalid argument"
    () => service.setProperties({ DevicePolicy: { reset: true } }),
    // @ts-expect-error "Invalid argument"
    () => service.setProperties({ ManagedOOMPreference: { reset: true } }),
    // @ts-expect-error "Invalid argument"
    () => service.setProperties({ ManagedOOMSwap: { reset: true } }),
    () =>
      // @ts-expect-error "Failed to parse ManagedOOMMemoryPressureLimit= value ''"
      service.setProperties({ ManagedOOMMemoryPressureLimit: { reset: true } }),
    // @ts-expect-error `Markers=` exits with 0 and clears nothing.
    () => service.setProperties({ Markers: { reset: true } }),
    // @ts-expect-error Of two bare markers systemd keeps the last.
    () => service.setProperties({ Markers: ['needs-restart', 'needs-reload'] }),
    // @ts-expect-error A user manager does not obey it.
    () => service.setProperties({ IPAccounting: true }),
    // @ts-expect-error systemd writes only the last one into its drop-in.
    () => system.setProperties({ NFTSet: [set, set] }),
    // @ts-expect-error "Cannot set ManagedOOMSwap for this unit type"
    () => socket.setProperties({ ManagedOOMSwap: 'kill' }),
  ];
  assert.deepEqual([taken.length, refused.length], [3, 24]);
});

void test('a state, a property and a relation that the handle does not give do not compile', () => {
  const manager = new Manager(['--user'], { env: {}, clock: globalThis });
  const unit = new Unit(manager, 'a.service');
  const service = new Service(manager, 'a.service');
  const refused = [
    // @ts-expect-error Its state is the one of each unit, with no `mainPid`.
    (): StartableUnit<'a.service', LoadedService, 'Id'> => unit,
    // @ts-expect-error A caller cannot name the state of a `Unit`.
    () => new Unit<'a.service', LoadedTimer>(manager, 'a.service'),
    // @ts-expect-error The same after the connection.
    () => new Unit<'a.service', Connection, LoadedTimer>(manager, 'a.service'),
    // @ts-expect-error systemd has no property of this name.
    () => unit.show(['Nonsense']),
    // @ts-expect-error A property of a service only.
    () => unit.show(['MainPID']),
    // @ts-expect-error `systemctl show` has no property for it.
    () => service.related('InSlice'),
    // @ts-expect-error `systemctl show` has no property for it.
    () => service.related('References'),
    // @ts-expect-error `systemctl show` has no property for it.
    () => service.related('ReferencedBy'),
  ];
  assert.equal(refused.length, 8);
});
