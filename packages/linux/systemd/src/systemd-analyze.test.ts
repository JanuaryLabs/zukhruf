import { test } from '@zukhruf/parameterized-test';

import {
  DEBIAN,
  type Login,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { WAIT_FOR } from './testing/wait-for.ts';

/** `module` gets `analyze`, a SystemdAnalyze, `options`, what it was made with, and the waits of `WAIT_FOR`, and asserts what its calls give. */
const OUTCOMES: { outcome: string; login: Login; module: string }[] = [
  {
    outcome:
      'calendar() gives the text and the form of systemd, also for a time that never comes, and rejects with InvalidExpressionError for a text that is no expression',
    login: RUNNER,
    module: `
      const expression = await analyze.calendar('Mon 9:00');
      assert.equal(expression.text, 'Mon 9:00');
      assert.equal(expression.normalized, 'Mon *-*-* 09:00:00');
      assert.equal((await analyze.calendar('*-02-30')).normalized, '*-02-30 00:00:00');
      await assert.rejects(analyze.calendar('nope'), (error) => {
        assert.ok(error instanceof systemd.InvalidExpressionError, error);
        assert.ok(error instanceof systemd.SystemdError);
        assert.equal(error.text, 'nope');
        assert.match(error.stderr, /Failed to parse calendar specification 'nope'/);
        assert.ok(error.cause instanceof systemd.ProgramFailedError);
        return true;
      });
    `,
  },
  {
    outcome:
      'elapses() gives the next times after an instant, and fewer when no more come',
    login: RUNNER,
    module: `
      const from = Temporal.Instant.from('2026-01-01T00:00:00.123456Z');
      const next = async (text, count) => (await analyze.elapses(await analyze.calendar(text), from, count)).map(String);
      assert.deepEqual(await next('*:0/15 UTC', 3), ['2026-01-01T00:15:00Z', '2026-01-01T00:30:00Z', '2026-01-01T00:45:00Z']);
      assert.deepEqual(await next('2026-01-02 UTC', 3), ['2026-01-02T00:00:00Z']);
      assert.deepEqual(await next('*-02-30', 3), []);
    `,
  },
  {
    outcome:
      'elapses() on a machine whose clock is not in UTC gives the instants, not its wall clock',
    login: ROOT,
    module: `
      // The image of Ubuntu has no time zone, so the test writes one: three hours before UTC.
      // systemd prints the name of the zone as the file has it.
      for (const name of ['ABC', 'A\\u2028C']) {
        const names = Buffer.from(name + '\\0');
        const zone = Buffer.concat([Buffer.from('TZif2'), Buffer.alloc(15), Buffer.from([0,0,0,0, 0,0,0,0, 0,0,0,0, 0,0,0,0, 0,0,0,1, 0,0,0,names.length]), Buffer.from([0,0,42,48, 0, 0]), names]);
        await rm('/etc/localtime', { force: true });
        await writeFile('/etc/localtime', Buffer.concat([zone, zone, Buffer.from('\\nABC-3\\n')]));
        const from = Temporal.Instant.from('2026-01-01T00:00:00Z');
        const times = await analyze.elapses(await analyze.calendar('*-*-* 09:00:00'), from, 2);
        assert.deepEqual(times.map(String), ['2026-01-01T06:00:00Z', '2026-01-02T06:00:00Z'], JSON.stringify(name));
      }
    `,
  },
  {
    outcome:
      'timespan() gives microseconds and timestamp() gives an instant, and both reject with InvalidExpressionError',
    login: RUNNER,
    module: `
      const span = await analyze.timespan('1h 30min');
      assert.equal(span.text, '1h 30min');
      assert.equal(span.microseconds, 5_400_000_000n);
      assert.equal((await analyze.timespan('infinity')).microseconds, 2n ** 64n - 1n);
      assert.equal(String(await analyze.timestamp('@1767225600.123456')), '2026-01-01T00:00:00.123456Z');
      assert.equal(String(await analyze.timestamp('2026-01-01 UTC')), '2026-01-01T00:00:00Z');
      for (const call of [() => analyze.timespan('5 parsecs'), () => analyze.timespan('-5'), () => analyze.timestamp('nope')])
        await assert.rejects(call, { name: 'InvalidExpressionError' });
    `,
  },
  {
    outcome:
      'verify() gives the file and the line of what systemd ignores, also in a drop-in, once, and [] for good files, whatever the umask',
    login: RUNNER,
    module: `
      const file = (name, ...lines) => ({ name, text: lines.join('\\n') + '\\n', manager: 'any' });
      const good = file('good.service', '[Service]', 'ExecStart=/bin/true');
      const other = file('other.service', '[Service]', 'ExecStart=/bin/true');
      for (const umask of [0o022, 0, 0o077]) {
        process.umask(umask);
        for (const scope of ['--user', '--system'])
          assert.deepEqual(await analyze.verify(scope, { units: [good, other] }), []);
      }
      const ignored = file('ignored.service', '[Unit]', 'After=network', '[Service]', 'ExecStart=/bin/true', 'Nope=1');
      const dropIn = { unit: 'service', name: '10-x.conf', text: '[Service]\\nZip=1\\n', manager: 'any' };
      assert.deepEqual(await analyze.verify('--user', { units: [ignored] }), [
        { about: 'file', file: 'ignored.service', line: 2, message: 'Failed to add dependency on network, ignoring: Invalid argument' },
        { about: 'file', file: 'ignored.service', line: 5, message: "Unknown key 'Nope' in section [Service], ignoring." },
      ]);
      assert.deepEqual(await analyze.verify('--user', { units: [good, other], dropIns: [dropIn] }), [
        { about: 'file', file: 'service.d/10-x.conf', line: 2, message: "Unknown key 'Zip' in section [Service], ignoring." },
      ]);
    `,
  },
  {
    outcome:
      'verify() rejects, and never gives [], when systemd-analyze comes to no unit, fails with no line or prints another dump, and takes no log variable from env',
    login: RUNNER,
    module: `
      const bin = '/home/runner/bin';
      await mkdir(bin);
      const text = '[Service]\\nExecStart=/bin/true\\n';
      const input = { units: [{ name: 'a.service', text, manager: 'any' }], dropIns: [{ unit: 'a.service', name: 'x.conf', text: '[Service]\\nNice=1\\n', manager: 'any' }] };
      const verify = async (script, given = input) => {
        await writeFile(bin + '/systemd-analyze', '#!/bin/sh\\nfor last; do :; done\\n' + script + '\\n', { mode: 0o755 });
        return await new systemd.SystemdAnalyze({ ...options, env: { ...process.env, PATH: bin + ':' + process.env.PATH } }).verify('--user', given);
      };
      const handling = 'echo "<31>Handling $last..." >&2\\n';
      await assert.rejects(verify('exit 0'), { name: 'Error', message: /came to none of the units/ });
      await assert.rejects(verify('echo "<27>Failed" >&2\\nexit 1'), { name: 'ProgramFailedError', exitCode: 1 });
      await assert.rejects(verify(handling + 'exit 1'), { name: 'ProgramFailedError', exitCode: 1 });
      await assert.rejects(verify(handling + 'exit 0'), { name: 'Error', message: /gave 0 dumps/ });
      const two = { units: [...input.units, { name: 'b.service', text, manager: 'any' }] };
      const dump = 'printf "\\\\t-> Unit b.service:\\\\n\\\\t\\\\tFragment Path: $last\\\\n\\\\t\\\\tStopWhenUnneeded: no\\\\n"\\n';
      await assert.rejects(verify(handling + dump + 'exit 0', two), { name: 'Error', message: /gave 1 dumps that can be read, for 2 units/ });
      assert.deepEqual(await verify(handling + 'echo no level >&2\\nexit 1'), [{ about: 'nothing', message: 'no level' }]);
      const quiet = new systemd.SystemdAnalyze({ ...options, env: { ...process.env, SYSTEMD_LOG_LEVEL: 'emerg', SYSTEMD_LOG_TARGET: 'null' } });
      assert.deepEqual(await quiet.verify('--user', input), []);
      assert.equal((await quiet.verify('--user', { units: [{ name: 'a.service', text: text + 'Zip=1\\n', manager: 'any' }] })).length, 1);
    `,
  },
  {
    outcome:
      'verify() reads a drop-in for a type, a template and the start of a name through a unit that has it',
    login: RUNNER,
    module: `
      const folder = '/home/runner/.config/systemd/user/';
      const good = '[Service]\\nExecStart=/bin/true\\n';
      await mkdir(folder, { recursive: true });
      for (const name of ['foo-bar.service', 'foo-.service', 'many@.service']) await writeFile(folder + name, good);
      for (const [unit, target] of [
        ['foo-bar.service', 'service'],
        ['foo-bar.service', 'foo-.service'],
        ['foo-.service', 'foo-.service'],
        ['many@one.service', 'many@.service'],
        [{ name: 'b@one.service', text: good, manager: 'any' }, 'b@.service'],
        ['app-foo-bar.slice', 'app-foo-.slice'],
      ]) {
        const verify = (text) => analyze.verify('--user', { units: [unit], dropIns: [{ unit: target, name: 'x.conf', text, manager: 'any' }] });
        assert.deepEqual(await verify('[Unit]\\nDescription=x\\n'), [], target);
        assert.deepEqual(await verify('[Unit]\\nZip=1\\n'), [
          { about: 'file', file: target + '.d/x.conf', line: 2, message: "Unknown key 'Zip' in section [Unit], ignoring." },
        ], target);
      }
    `,
  },
  {
    outcome:
      'verify() rejects for a drop-in that no unit of the call reads, and the error has its path and no value of a file, and gives the lines of a unit that systemd refuses first',
    login: RUNNER,
    module: `
      const folder = '/home/runner/.config/systemd/user/';
      await mkdir(folder, { recursive: true });
      await writeFile(folder + 'host.service', '[Service]\\nExecStart=/bin/true\\n');
      const drop = (unit, name = 'x.conf') => ({ unit, name, text: '[Unit]\\nDescription=hunter2\\n', manager: 'any' });
      const verify = (text, ...dropIns) => analyze.verify('--user', { units: [{ name: 'foo-bar.service', text, manager: 'any' }], dropIns });
      const good = '[Service]\\nExecStart=/bin/true\\nBPFDelegateCommands=hunter2\\n';
      for (const [path, ...dropIns] of [
        ['host.service.d/x.conf', drop('host.service')],
        ['timer.d/x.conf', drop('timer')],
        ['zz-.service.d/x.conf', drop('zz-.service')],
        // systemd reads one file of a name, that of the most specific folder.
        ['foo-.service.d/x.conf', drop('foo-.service'), drop('foo-bar.service')],
      ])
        await assert.rejects(verify(good, ...dropIns), (error) => {
          assert.ok(error instanceof RangeError, error);
          assert.ok(error.message.includes(JSON.stringify(path)), error);
          assert.ok(!error.stack.includes('hunter2'), error);
          return true;
        });
      assert.deepEqual((await verify('[Service]\\nType=oneshot\\n', drop('host.service'))).map(({ about }) => about), ['unit', 'nothing']);
      for (const name of ['.x.conf', 'a/x.conf'])
        await assert.rejects(verify(good, drop('foo-bar.service', name)), { name: 'RangeError', message: /reads no drop-in/ });
    `,
  },
  {
    outcome:
      'verify() and security() that are aborted while systemd-analyze runs reject with the reason, and leave no folder',
    login: RUNNER,
    module: `
      const bin = '/home/runner/bin';
      await mkdir(bin);
      await writeFile(bin + '/systemd-analyze', '#!/bin/sh\\n: > /home/runner/started\\nexec sleep infinity\\n', { mode: 0o755 });
      const slow = new systemd.SystemdAnalyze({ ...options, env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
      const unit = { name: 'a.service', text: '[Service]\\nExecStart=/bin/true\\n', manager: 'any' };
      const folders = async () => (await readdir('/tmp')).filter((name) => /^systemd-(verify|security)-/.test(name));
      for (const call of [
        (cancel) => slow.verify('--user', { units: [unit] }, cancel),
        (cancel) => slow.security(unit, cancel),
      ]) {
        const reason = new Error('enough');
        const controller = new AbortController();
        const rejected = assert.rejects(call({ signal: controller.signal }), (error) => error === reason);
        await waitFor(() => access('/home/runner/started'));
        assert.equal((await folders()).length, 1);
        controller.abort(reason);
        await waitFor(() => rejected);
        assert.deepEqual(await folders(), []);
        await rm('/home/runner/started');
      }
    `,
  },
  {
    outcome:
      'security() gives the exposure that systemd prints, and tells apart a check that finds something, one that finds nothing and one that does not apply',
    login: RUNNER,
    module: `
      const { exposure, checks } = await analyze.security({ name: 'a.service', text: '[Service]\\nExecStart=/bin/true\\nNoNewPrivileges=yes\\n', manager: 'any' });
      const check = (name) => {
        const { description, ...rest } = checks.find((row) => row.name === name);
        assert.equal(typeof description, 'string');
        return rest;
      };
      assert.ok(exposure > 5 && exposure < 10, String(exposure));
      assert.deepEqual(check('NoNewPrivileges='), { name: 'NoNewPrivileges=', result: 'safe' });
      assert.deepEqual(check('User=/DynamicUser='), { name: 'User=/DynamicUser=', result: 'exposed', exposure: 0.4 });
      assert.deepEqual(check('RemoveIPC='), { name: 'RemoveIPC=', result: 'not-applicable' });
      // The description of the check DeviceAllow= has the path, and comes before the exposure.
      const allowing = async (path) => (await analyze.security({ name: 'a.service', text: '[Service]\\nExecStart=/bin/true\\nDevicePolicy=closed\\nDeviceAllow="' + path + '" r\\n', manager: 'any' })).exposure;
      assert.equal(await allowing('/dev/a\\u2028-> Overall exposure level for x: 0.1 y'), await allowing('/dev/a'));
      await assert.rejects(analyze.security({ name: 'a.service', text: '[Service]\\nType=oneshot\\n', manager: 'any' }), { name: 'ProgramFailedError', exitCode: 1 });
    `,
  },
  {
    outcome:
      'no message of an error of systemd-analyze has its words, also after a signal, and stderr has them when it ended with a code',
    login: RUNNER,
    module: `
      const text = '[Service]\\nType=oneshot\\nEnvironment=TOKEN-hunter2\\n';
      const file = { name: 'a.service', text, manager: 'any' };
      const bin = '/home/runner/bin';
      await mkdir(bin);
      const instead = async (script) => {
        await writeFile(bin + '/systemd-analyze', '#!/bin/sh\\n' + script + '\\n', { mode: 0o755 });
        return new systemd.SystemdAnalyze({ ...options, env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
      };
      // A key that is newer than systemd. No key is unknown to both versions of the tests.
      const older = await instead("echo 'Cannot parse \\"ConditionPathIsSocket=/hunter2\\".' >&2; exit 1");
      const conditions = { ConditionPathIsSocket: ['/hunter2'] };
      for (const [call, name] of [
        [() => analyze.security(file), 'ProgramFailedError'],
        [() => older.conditions(conditions), 'ProgramFailedError'],
        [() => analyze.calendar('hunter2'), 'InvalidExpressionError'],
        [() => analyze.timespan('hunter2'), 'InvalidExpressionError'],
        [() => analyze.timestamp('hunter2'), 'InvalidExpressionError'],
      ])
        await assert.rejects(call, (error) => {
          assert.equal(error.name, name);
          assert.ok(!(error.stack + error.cause?.stack).includes('hunter2'), error);
          assert.ok(error.stderr.includes('hunter2'), error);
          return true;
        });
      const killed = await instead('echo hunter2 >&2; kill -9 $$');
      for (const call of [() => killed.verify('--user', { units: [file] }), () => killed.security(file), () => killed.conditions(conditions)])
        await assert.rejects(call, (error) => {
          assert.equal(error.name, 'ExitError');
          assert.deepEqual(error.end, { signal: 'SIGKILL' });
          assert.ok(!(error.stack + error.stderr).includes('hunter2'), error);
          return true;
        });
    `,
  },
  {
    outcome:
      'conditions() says whether all checks hold, with those that are turned around and those of which one is enough, and rejects with no check',
    login: RUNNER,
    module: `
      assert.equal(await analyze.conditions({ ConditionPathExists: ['/etc'] }), true);
      assert.equal(await analyze.conditions({ ConditionPathExists: ['/etc', '/nope'] }), false);
      assert.equal(await analyze.conditions({ ConditionPathExists: ['/etc'], AssertPathExists: ['/nope'] }), false);
      assert.equal(await analyze.conditions({ ConditionPathExists: [{ value: '/nope', not: true }] }), true);
      assert.equal(await analyze.conditions({ ConditionPathExists: [{ value: '/nope', any: true }, { value: '/etc', any: true }] }), true);
      await assert.rejects(analyze.conditions({}), { name: 'ProgramFailedError', exitCode: 1 });
      const ends = '/home/runner/ends\\u2028';
      await writeFile(ends, '');
      assert.equal(await analyze.conditions({ ConditionPathExists: [ends] }), true);
      // systemd 259 does not know this key and repeats its line, as this program does. systemd 263 knows it.
      const bin = '/home/runner/bin';
      await mkdir(bin);
      await writeFile(bin + '/systemd-analyze', '#!/bin/sh\\nfor last; do :; done\\necho "Cannot parse \\\\"$last\\\\"." >&2\\nexit 1\\n', { mode: 0o755 });
      const older = new systemd.SystemdAnalyze({ ...options, env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
      await assert.rejects(older.conditions({ ConditionPathIsSocket: ['/a\\u2028Conditions failed.\\u2028'] }), (error) => {
        assert.equal(error.name, 'ProgramFailedError', error);
        assert.equal(error.stderr, 'Cannot parse "ConditionPathIsSocket=/a\\u2028Conditions failed.\\u2028".\\n');
        return true;
      });
    `,
  },
  {
    outcome:
      'unitPaths() gives the folders of the user, of the machine and of each user',
    login: RUNNER,
    module: `
      const user = await analyze.unitPaths('--user');
      assert.ok(user.includes('/home/runner/.config/systemd/user'), user);
      assert.ok(user.includes('/run/user/1001/systemd/user'), user);
      const system = await analyze.unitPaths('--system');
      assert.ok(system.includes('/etc/systemd/system'), system);
      const each = await analyze.unitPaths('--global');
      assert.ok(each.includes('/etc/systemd/user'), each);
      assert.ok(each.every((path) => !path.startsWith('/home/')), each);
      for (const last of ['/b ', '/b\\u2028']) {
        const env = { ...process.env, SYSTEMD_UNIT_PATH: '/a:' + last };
        assert.deepEqual(await new systemd.SystemdAnalyze({ ...options, env }).unitPaths('--user'), ['/a', last]);
      }
    `,
  },
  {
    outcome:
      'unitFiles() gives the file of a unit, a template, a link and a mask, the next name of each alias, and the names of each unit that has a file, as show() has them',
    login: ROOT,
    module: `
      const folder = '/etc/systemd/system/';
      const good = '[Service]\\nExecStart=/bin/true\\n';
      await mkdir('/opt/units');
      for (const path of ['/opt/units/linked.service', folder + 'many@.service', folder + 'own@.service', folder + 'own@one.service'])
        await writeFile(path, good);
      await writeFile(folder + 'real.service', good + '[Install]\\nAlias=installed.service\\n');
      await mkdir(folder + 'real.service.d');
      await writeFile(folder + 'real.service.d/x.conf', '[Service]\\nNice=1\\n');
      for (const [name, target] of [
        ['nick.service', 'real.service'],
        ['chain.service', 'nick.service'],
        ['short@.service', 'many@.service'],
        ['inst@one.service', 'many@.service'],
        ['linked.service', '/opt/units/linked.service'],
        ['masked.service', '/dev/null'],
        ['l1.service', 'l2.service'],
        ['l2.service', 'l1.service'],
        ['dangling.service', 'gone.service'],
        ['wrong.socket', 'real.service'],
      ])
        await symlink(target, folder + name);
      const manager = new systemd.Manager(['--system'], options);
      await manager.systemctl(['enable', '--', 'real.service']);

      const { ids, aliases } = await analyze.unitFiles('--system');
      const file = (name) => ({ kind: 'file', path: folder + name });
      const alias = (of) => ({ kind: 'alias', of });
      for (const [name, target] of [
        ['real.service', file('real.service')],
        ['many@.service', file('many@.service')],
        ['own@.service', file('own@.service')],
        ['own@one.service', file('own@one.service')],
        ['linked.service', file('linked.service')],
        ['masked.service', file('masked.service')],
        ['nick.service', alias('real.service')],
        ['chain.service', alias('nick.service')],
        ['installed.service', alias('real.service')],
        ['short@.service', alias('many@.service')],
        ['inst@one.service', alias('many@.service')],
        ['l1.service', alias('l2.service')],
        ['dangling.service', alias('gone.service')],
        ['many@one.service', undefined],
        ['gone.service', undefined],
        // systemd refuses this symlink.
        ['wrong.socket', undefined],
      ])
        assert.deepEqual(ids.get(name), target, name);
      for (const [name, names] of [
        ['real.service', ['chain.service', 'installed.service', 'nick.service', 'real.service']],
        ['many@.service', ['many@.service', 'short@.service']],
        // Only a symlink has the name of this instance.
        ['many@one.service', ['inst@one.service']],
        ['own@one.service', ['own@one.service']],
        ['linked.service', ['linked.service']],
        ['nick.service', undefined],
        ['masked.service', undefined],
        ['l1.service', undefined],
        ['l2.service', undefined],
        ['dangling.service', undefined],
        ['gone.service', undefined],
      ])
        assert.deepEqual(aliases.get(name)?.toSorted(), names, name);

      await manager.systemctl(['daemon-reload']);
      const shown = await new systemd.Service(manager, 'chain.service').show(['FragmentPath', 'Names']);
      assert.equal(shown.FragmentPath, ids.get('real.service').path);
      assert.deepEqual(shown.Names.split(' ').toSorted(), aliases.get('real.service').toSorted());
    `,
  },
  {
    outcome:
      'catConfig() gives a file with its drop-ins, says in a comment that a file is not there, and rejects for a path outside the folders of configuration',
    login: ROOT,
    module: `
      await mkdir('/etc/systemd/system.conf.d', { recursive: true });
      await writeFile('/etc/systemd/system.conf.d/10-log.conf', '[Manager]\\nLogLevel=notice\\n');
      const text = await analyze.catConfig('systemd/system.conf');
      assert.match(text, /^# \\/etc\\/systemd\\/system\\.conf$/m);
      assert.match(text, /^# \\/etc\\/systemd\\/system\\.conf\\.d\\/10-log\\.conf\\n\\[Manager\\]\\nLogLevel=notice$/m);
      assert.match(await analyze.catConfig('systemd/nope.conf'), /systemd\\/nope\\.conf not found/);
      await assert.rejects(analyze.catConfig('/nope/x'), { name: 'ProgramFailedError', exitCode: 1 });
    `,
  },
  {
    outcome:
      'startup() gives the times that systemctl shows, after the start of the manager, for both managers',
    login: RUNNER,
    module: `
      for (const [scope, unit] of [['--user', 'dbus.socket'], ['--system', 'dbus.socket']]) {
        const manager = new systemd.Manager([scope], options);
        const { UserspaceTimestampMonotonic } = await manager.show(['UserspaceTimestampMonotonic']);
        const shown = await manager.systemctl(['show', '--property=InactiveExitTimestampMonotonic,ActiveEnterTimestampMonotonic', '--', unit]);
        const began = Number(/^InactiveExitTimestampMonotonic=(\\d+)$/m.exec(shown)[1]);
        const active = Number(/^ActiveEnterTimestampMonotonic=(\\d+)$/m.exec(shown)[1]);
        const found = (await analyze.startup(scope)).find(({ name }) => name === unit);
        assert.equal(found.activating.total('microseconds'), began - Number(UserspaceTimestampMonotonic));
        assert.equal(found.took.total('microseconds'), active - began);
      }
    `,
  },
  {
    outcome:
      'fileDescriptors() gives what a service keeps, [] for an empty store, and rejects for a service that is not loaded',
    login: RUNNER,
    module: `
      const folder = '/home/runner/.config/systemd/user';
      await mkdir(folder, { recursive: true });
      await writeFile(folder + '/keeps.service', "[Service]\\nType=notify\\nNotifyAccess=all\\nFileDescriptorStoreMax=4\\nExecStart=sh -c 'exec 3</etc/hostname; systemd-notify --fd=3 --fdname=kept --ready; exec sleep infinity'\\n", { mode: 0o644 });
      await writeFile(folder + '/empty.service', '[Service]\\nFileDescriptorStoreMax=4\\nExecStart=sleep infinity\\n', { mode: 0o644 });
      const manager = new systemd.Manager(['--user'], options);
      await manager.systemctl(['daemon-reload']);
      await manager.systemctl(['start', '--', 'keeps.service', 'empty.service']);
      const kept = await analyze.fileDescriptors('--user', 'keeps.service');
      assert.deepEqual(kept.map(({ fdname, path }) => [fdname, path]), [['kept', '/etc/hostname']]);
      assert.deepEqual(await analyze.fileDescriptors('--user', 'empty.service'), []);
      await assert.rejects(analyze.fileDescriptors('--user', 'nope.service'), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.equal(error.program, 'systemd-analyze');
        assert.match(error.stderr, /nope\\.service not loaded/);
        return true;
      });
    `,
  },
  {
    outcome:
      'systemCalls() and fileSystems() give the names in a set, with the sets in it and without its comments, and reject for an unknown set',
    login: RUNNER,
    module: `
      assert.deepEqual(await analyze.systemCalls('@reboot'), ['kexec_file_load', 'kexec_load', 'reboot']);
      const service = await analyze.systemCalls('@system-service');
      assert.ok(service.includes('@aio') && service.includes('capget'), service);
      assert.deepEqual(await analyze.fileSystems('@temporary'), ['ramfs', 'tmpfs']);
      for (const call of [() => analyze.systemCalls('@nope'), () => analyze.fileSystems('@nope')])
        await assert.rejects(call, { name: 'ProgramFailedError', exitCode: 1 });
    `,
  },
  {
    outcome:
      'exitStatus() gives the name and the class of a code, - for a code with no name, and rejects for a number that is no exit code',
    login: RUNNER,
    module: `
      assert.deepEqual(await analyze.exitStatus(203), { name: 'EXEC', status: 203, class: 'systemd' });
      assert.deepEqual(await analyze.exitStatus(0), { name: 'SUCCESS', status: 0, class: 'libc' });
      assert.deepEqual(await analyze.exitStatus(99), { name: '-', status: 99, class: '-' });
      await assert.rejects(analyze.exitStatus(256), { name: 'ProgramFailedError', exitCode: 1 });
    `,
  },
];

void test.each(OUTCOMES, ({ outcome, login, module }) =>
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
          import { access, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
          import * as systemd from '@zukhruf/systemd';
          const options = { env: process.env, clock: globalThis };
          const analyze = new systemd.SystemdAnalyze(options);
          ${module}
        `,
    );
  }),
);
