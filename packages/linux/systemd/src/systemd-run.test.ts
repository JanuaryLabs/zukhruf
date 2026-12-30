import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import type {
  ExecKeys,
  ResourceControlKeys,
  SystemExecKeys,
} from './directives.generated.ts';
import { SystemdRun, type UnreadKey } from './systemd-run.ts';
import {
  DEBIAN,
  type Login,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';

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
];

void test.each(OUTCOMES, ({ outcome, login, scope, module }) =>
  test(outcome, async (t) => {
    // Arrange
    await using machine = await startMachine(DEBIAN, t.signal);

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
          import { Command } from '@zukhruf/process';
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
