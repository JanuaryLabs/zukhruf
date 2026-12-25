import { test } from '@zukhruf/parameterized-test';

import {
  DISTRIBUTIONS,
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
      'verify() gives a line about a unit under its name, of a template too, and one that names nothing, also with exit code 0',
    login: RUNNER,
    module: `
      const verify = (name, text) => analyze.verify('--user', { units: [{ name, text, manager: 'any' }] });
      assert.deepEqual(await verify('a.service', '[Service]\\nType=oneshot\\n'), [
        { about: 'unit', unit: 'a.service', message: 'Service has no ExecStart=, ExecStop=, or SuccessAction=. Refusing.' },
        { about: 'nothing', message: 'Unit a.service has a bad unit file setting.' },
      ]);
      assert.deepEqual(await verify('a@.service', '[Service]\\nExecStart=/nope/%i\\n'), [
        { about: 'unit', unit: 'a@test_instance.service', message: 'Command /nope/test_instance is not executable: No such file or directory' },
      ]);
      assert.deepEqual(await verify('a.service', '[Service]\\nExecStart=/bin/true\\nBPFDelegateCommands=x\\n'), [
        { about: 'nothing', message: 'Unknown BPF delegate option, ignoring: x' },
      ]);
    `,
  },
  {
    outcome:
      'verify() gives also each line about a file and a unit of the machine, under a label of its own, and removes its folder',
    login: ROOT,
    module: `
      const folder = '/etc/systemd/system/';
      const good = '[Service]\\nExecStart=/bin/true\\n';
      const verify = (text) => analyze.verify('--system', { units: [{ name: 'a.service', text, manager: 'any' }] });
      const broken = [
        { about: 'unit', unit: 'broken.service', message: 'Service has no ExecStart=, ExecStop=, or SuccessAction=. Refusing.' },
        { about: 'unit', unit: 'broken.service', message: 'Cannot add dependency job, ignoring: Unit broken.service has a bad unit file setting.' },
      ];
      await writeFile(folder + 'broken.service', '[Service]\\nType=oneshot\\n');
      assert.deepEqual(await verify(good), []);
      assert.deepEqual(await verify('[Unit]\\nWants=broken.service\\n' + good), broken);
      await mkdir(folder + 'service.d', { recursive: true });
      await writeFile(folder + 'service.d/z.conf', '[Service]\\nZip=1\\n');
      const typo = { about: 'machine file', file: folder + 'service.d/z.conf', line: 2, message: "Unknown key 'Zip' in section [Service], ignoring." };
      assert.deepEqual(await verify('[Unit]\\nWants=broken.service\\n' + good), [typo, ...broken]);
      assert.deepEqual(await verify(good + 'BPFDelegateCommands=x\\n'), [{ about: 'nothing', message: 'Unknown BPF delegate option, ignoring: x' }, typo]);
      assert.deepEqual((await readdir('/tmp')).filter((name) => name.startsWith('systemd-verify-')), []);
    `,
  },
  {
    outcome:
      'verify() for a user manager with no XDG_RUNTIME_DIR rejects, because systemd-analyze reads no file then',
    login: { User: 'runner', Env: [] },
    module: `
      const good = { name: 'good.service', text: '[Service]\\nExecStart=/bin/true\\n', manager: 'any' };
      await assert.rejects(analyze.verify('--user', { units: [good] }), (error) => {
        assert.ok(error instanceof systemd.ProgramFailedError, error);
        assert.match(error.stderr, /Failed to initialize manager/);
        return true;
      });
      const elsewhere = new systemd.SystemdAnalyze({ ...options, env: { ...process.env, XDG_RUNTIME_DIR: '/nope/run' } });
      await assert.rejects(elsewhere.verify('--user', { units: [good] }), { name: 'ProgramFailedError', exitCode: 1 });
      assert.deepEqual(await analyze.verify('--system', { units: [good] }), []);
    `,
  },
  {
    outcome:
      'verify() gives what systemd says about a unit of the machine with a drop-in under its real name, also through a chain of aliases',
    login: ROOT,
    module: `
      const folder = '/etc/systemd/system/';
      for (const name of ['real.service', 'other@.service']) await writeFile(folder + name, '[Service]\\nExecStart=/bin/true\\n');
      for (const [alias, target] of [
        ['nick.service', 'real.service'],
        ['mid@.service', 'other@.service'],
        ['inst@one.service', 'mid@one.service'],
      ])
        await symlink(target, folder + alias);
      const verify = (unit, text) => analyze.verify('--system', { units: [unit], dropIns: [{ unit, name: 'x.conf', text, manager: 'any' }] });
      for (const [unit, real] of [
        ['real.service', 'real.service'],
        ['nick.service', 'real.service'],
        ['mid@.service', 'other@test_instance.service'],
        ['mid@one.service', 'other@one.service'],
        ['inst@one.service', 'other@one.service'],
      ]) {
        // Exit code 0.
        assert.deepEqual(await verify(unit, '[Service]\\nType=oneshot\\nRuntimeMaxSec=5\\n'), [
          { about: 'unit', unit: real, message: 'RuntimeMaxSec= has no effect in combination with Type=oneshot. Ignoring.' },
        ], unit);
        assert.deepEqual(await verify(unit, '[Service]\\nZip=1\\nExecStart=\\n'), [
          { about: 'file', file: unit + '.d/x.conf', line: 2, message: "Unknown key 'Zip' in section [Service], ignoring." },
          { about: 'unit', unit: real, message: 'Service has no ExecStart=, ExecStop=, or SuccessAction=. Refusing.' },
          { about: 'nothing', message: 'Unit ' + real + ' has a bad unit file setting.' },
        ], unit);
        assert.deepEqual(await verify(unit, '[Service]\\nNice=1\\n'), [], unit);
      }
    `,
  },
  {
    outcome:
      'verify() gives a line for a unit that systemd does not load: one that is nowhere, a loop of links, a link to nothing, a mask and a scope',
    login: ROOT,
    module: `
      const folder = '/etc/systemd/system/';
      for (const [alias, target] of [['l1.service', 'l2.service'], ['l2.service', 'l1.service'], ['dangling.service', 'gone.service'], ['masked.service', '/dev/null']])
        await symlink(target, folder + alias);
      for (const [unit, says] of [
        ['nowhere.service', 'not found.'],
        ['l1.service', 'not found.'],
        ['dangling.service', 'not found.'],
        ['init.scope', 'not found.'],
        ['masked.service', 'is masked.'],
      ])
        assert.deepEqual(await analyze.verify('--system', { units: [unit], dropIns: [{ unit, name: 'x.conf', text: '[Unit]\\nDescription=x\\n', manager: 'any' }] }), [
          { about: 'nothing', message: 'Unit ' + unit + ' ' + says },
        ], unit);
    `,
  },
  {
    outcome:
      'verify() keeps each line that a value of a file makes, and no such line makes it reject',
    login: ROOT,
    module: `
      await writeFile('/etc/systemd/system/real.service', '[Service]\\nExecStart=/bin/true\\n');
      const text = '[Service]\\nExecStart=/bin/true\\nEnvironment="x\\\\nUnit real.service not found."\\nEnvironment="y\\\\n/etc/f:9: forged"\\n';
      const problems = await analyze.verify('--system', {
        units: [{ name: 'a.service', text, manager: 'any' }, 'real.service'],
        dropIns: [{ unit: 'real.service', name: 'x.conf', text: '[Service]\\nNice=1\\n', manager: 'any' }],
      });
      assert.deepEqual(problems, [
        { about: 'file', file: 'a.service', line: 3, message: 'Invalid environment assignment, ignoring: x' },
        { about: 'nothing', message: 'Unit real.service not found.' },
        { about: 'file', file: 'a.service', line: 4, message: 'Invalid environment assignment, ignoring: y' },
        { about: 'machine file', file: '/etc/f', line: 9, message: 'forged' },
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
      'the limit of verify(): a unit with a low LogLevelMax= hides its own messages, as in the journal, and gives [], and without that key they come',
    login: RUNNER,
    module: `
      const service = (Service) => new systemd.ServiceFile({ name: 'a.service', manager: 'any', Service: { ExecStart: ['/bin/true'], ...Service } });
      const dropIn = new systemd.DropInFile({ unit: 'a.service', name: 'x.conf', manager: 'any', Unit: { After: ['a.service'] } });
      const verify = (Service) => analyze.verify('--user', { units: [service(Service)], dropIns: [dropIn] });
      assert.deepEqual(await verify({ LogLevelMax: 'emerg' }), []);
      assert.deepEqual(await verify({}), [{ about: 'unit', unit: 'a.service', message: 'Dependency After=a.service is dropped.' }]);
      const warned = '[Service]\\nType=oneshot\\nRuntimeMaxSec=5\\nExecStart=/bin/true\\n';
      const only = (text) => analyze.verify('--user', { units: [{ name: 'a.service', text, manager: 'any' }] });
      assert.deepEqual(await only(warned + 'LogLevelMax=emerg\\n'), []);
      assert.deepEqual(await only(warned), [{ about: 'unit', unit: 'a.service', message: 'RuntimeMaxSec= has no effect in combination with Type=oneshot. Ignoring.' }]);
    `,
  },
  {
    outcome:
      'verify() rejects for a file of a unit that systemd does not read, because its instance has a file of its own on the machine or in the call',
    login: ROOT,
    module: `
      const good = '[Service]\\nExecStart=/bin/true\\n';
      const file = (name, text) => ({ name, text, manager: 'any' });
      const template = file('m@.service', '[Service]\\nZip=1\\n');
      const unread = { name: 'RangeError', message: /"m@\\.service"/ };
      assert.equal((await analyze.verify('--system', { units: [template] })).length, 3);
      await assert.rejects(analyze.verify('--system', { units: [template, file('m@test_instance.service', good)] }), unread);
      await writeFile('/etc/systemd/system/m@test_instance.service', good);
      await assert.rejects(analyze.verify('--system', { units: [template] }), unread);
      // A value that looks like the path of the file in the dump.
      const forger = file('a.service', good + 'Environment="X=y\\\\n\\\\t\\\\tFragment Path: %Y/m@.service"\\n');
      await assert.rejects(analyze.verify('--system', { units: [forger, template] }), unread);
    `,
  },
  {
    outcome:
      'verify() takes no value of a file for a line of the dump: a path in it is not read, the start of a dump is no unit, and a whole dump makes it reject',
    login: RUNNER,
    module: `
      const good = '[Service]\\nExecStart=/bin/true\\n';
      const file = (name, text) => ({ name, text, manager: 'any' });
      const saying = (value) => file('a.service', good + 'Environment="X=y\\\\n' + value + '"\\n');
      const typo = { unit: 'zz-.service', name: 'x.conf', text: '[Service]\\nZip=1\\n', manager: 'any' };
      await assert.rejects(
        analyze.verify('--user', { units: [saying('\\\\t\\\\tDropIn Path: %Y/zz-.service.d/x.conf')], dropIns: [typo] }),
        { name: 'RangeError', message: /"zz-\\.service\\.d\\/x\\.conf"/ },
      );
      const start = saying('\\\\t-> Unit z.service:');
      assert.deepEqual(await analyze.verify('--user', { units: [start] }), []);
      assert.deepEqual(await analyze.verify('--user', {
        units: [file('bad.service', '[Service]\\nType=oneshot\\n'), start],
        dropIns: [{ unit: 'bad.service', name: 'x.conf', text: '[Unit]\\nDescription=x\\n', manager: 'any' }],
      }), [
        { about: 'unit', unit: 'bad.service', message: 'Service has no ExecStart=, ExecStop=, or SuccessAction=. Refusing.' },
        { about: 'nothing', message: 'Unit bad.service has a bad unit file setting.' },
      ]);
      const whole = saying('\\\\t-> Unit z.service:\\\\n\\\\t\\\\tDropIn Path: %Y/zz-.service.d/x.conf\\\\n\\\\t\\\\tStopWhenUnneeded: no');
      await assert.rejects(analyze.verify('--user', { units: [whole], dropIns: [typo] }), { name: 'Error', message: /gave 2 dumps/ });
    `,
  },
  {
    outcome:
      'verify() reads a dump with a U+2028, a U+2029 or a carriage return in a line: from a unit file, a drop-in, its name and a unit of the machine',
    login: ROOT,
    module: `
      const good = '[Service]\\nExecStart=/bin/true\\n';
      const file = (name, text) => ({ name, text, manager: 'any' });
      for (const separator of ['\\u2028', '\\u2029']) {
        const described = '[Unit]\\nDescription=a' + separator + 'b\\n';
        const dropIn = (unit, name = 'x.conf') => ({ unit, name, text: described, manager: 'any' });
        await writeFile('/etc/systemd/system/real.service', described + good);
        for (const input of [
          { units: [file('a.service', described + good)] },
          { units: [file('a.service', good)], dropIns: [dropIn('a.service')] },
          { units: [file('a.service', good)], dropIns: [dropIn('a.service', 'a' + separator + 'b.conf')] },
          { units: ['real.service'] },
        ])
          assert.deepEqual(await analyze.verify('--system', input), [], JSON.stringify(input));
        assert.deepEqual(await analyze.verify('--system', { units: [file('a.service', described + 'Zip=1\\n' + good)] }), [
          { about: 'file', file: 'a.service', line: 3, message: "Unknown key 'Zip' in section [Unit], ignoring." },
        ]);
      }
      // systemd 259 takes the carriage return into the description, and 263 gives a line about it.
      const problems = await analyze.verify('--system', { units: [file('v@.service', '[Unit]\\nDescription=%I\\n' + good), 'v@a\\\\x0db.service'] });
      assert.ok(problems.every(({ message }) => message.startsWith('Unit description contains control characters')), JSON.stringify(problems));
    `,
  },
  {
    outcome:
      'verify() and security() read their own files when TMPDIR has a colon in it, and verify() rejects for the name of a unit that systemd-analyze would read as another one',
    login: ROOT,
    module: `
      const good = '[Service]\\nExecStart=/bin/true\\n';
      const file = (name, text) => ({ name, text, manager: 'any' });
      await writeFile('/etc/systemd/system/real.service', good);
      const safer = file('real.service', good + 'NoNewPrivileges=yes\\nPrivateTmp=yes\\nPrivateNetwork=yes\\n');
      const { exposure } = await analyze.security(safer);
      await mkdir('/tmp/a:b');
      process.env.TMPDIR = '/tmp/a:b';
      assert.deepEqual(await analyze.verify('--system', { units: [file('a.service', good)] }), []);
      assert.equal((await analyze.verify('--system', { units: [file('a.service', good + 'Zip=1\\n')] })).length, 1);
      assert.equal((await analyze.security(safer)).exposure, exposure);
      for (const name of ['a.service:b.service', 'w@a:b.service', 'x/real.service', 'v@a\\\\x0ab.service'])
        for (const unit of [name, file(name, good)])
          await assert.rejects(analyze.verify('--system', { units: [file('a.service', good), unit] }), (error) => {
            assert.ok(error instanceof RangeError, error);
            assert.ok(error.message.includes(JSON.stringify(name)), error);
            return true;
          });
    `,
  },
  {
    outcome:
      'verify() reads its own files before the folders of SYSTEMD_UNIT_PATH, and those of systemd only when they count in that value',
    login: RUNNER,
    module: `
      const folder = '/home/runner/.config/systemd/user';
      const elsewhere = '/home/runner/units';
      const text = '[Unit]\\nDefaultDependencies=no\\n[Service]\\nExecStart=/bin/true\\n';
      await mkdir(folder, { recursive: true });
      await mkdir(elsewhere + '/own.service.d', { recursive: true });
      await writeFile(folder + '/host.service', text);
      await writeFile(elsewhere + '/own.service', text);
      // systemd reads one file of a name, that of the first folder.
      await writeFile(elsewhere + '/own.service.d/x.conf', '[Service]\\nNice=1\\n');
      const verify = (SYSTEMD_UNIT_PATH, unit) => new systemd.SystemdAnalyze({ ...options, env: { ...process.env, SYSTEMD_UNIT_PATH } })
        .verify('--user', { units: [unit], dropIns: [{ unit, name: 'x.conf', text: '[Service]\\nZip=1\\n', manager: 'any' }] });
      for (const [unitPath, unit] of [
        [elsewhere, 'own.service'],
        [elsewhere + ':', 'own.service'],
        [elsewhere + ':', 'host.service'],
        [':', 'host.service'],
        [undefined, 'host.service'],
      ])
        assert.deepEqual(await verify(unitPath, unit), [
          { about: 'file', file: unit + '.d/x.conf', line: 2, message: "Unknown key 'Zip' in section [Service], ignoring." },
        ], unitPath + ' ' + unit);
      for (const [unitPath, unit] of [
        [elsewhere, 'host.service'],
        ['', 'host.service'],
        [undefined, 'own.service'],
      ])
        assert.ok((await verify(unitPath, unit)).some(({ message }) => message === 'Unit ' + unit + ' not found.'), unitPath + ' ' + unit);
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
      'verify() rejects for two units or two drop-ins with one path, before it writes a file',
    login: RUNNER,
    module: `
      const unit = { name: 'a.service', text: '[Service]\\nExecStart=/bin/true\\n', manager: 'any' };
      const dropIn = { unit: 'a.service', name: 'x.conf', text: '[Service]\\nNice=1\\n', manager: 'any' };
      // No program is there, so a call that comes to its start rejects with another error.
      const nowhere = new systemd.SystemdAnalyze({ ...options, env: { PATH: '/nope' } });
      await assert.rejects(nowhere.verify('--user', { units: [unit, unit] }), { name: 'RangeError', message: /"a\\.service"/ });
      await assert.rejects(nowhere.verify('--user', { units: [unit], dropIns: [dropIn, dropIn] }), { name: 'RangeError', message: /"a\\.service\\.d\\/x\\.conf"/ });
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
      'a text of the caller that systemd-analyze repeats is no refusal of permission',
    login: RUNNER,
    module: `
      await assert.rejects(analyze.calendar('nope: Access denied'), { name: 'InvalidExpressionError' });
      const text = '[Service]\\nType=oneshot\\nNope: Access denied=1\\n';
      const [problem] = await analyze.verify('--user', { units: [{ name: 'a.service', text, manager: 'any' }] });
      assert.deepEqual(problem, { about: 'file', file: 'a.service', line: 3, message: "Unknown key 'Nope: Access denied' in section [Service], ignoring." });
      await assert.rejects(analyze.security({ name: 'a.service', text, manager: 'any' }), { name: 'ProgramFailedError' });
    `,
  },
  {
    outcome:
      'an answer that the package cannot read is an error with no text of systemd-analyze in it',
    login: RUNNER,
    module: `
      const bin = '/home/runner/bin';
      await mkdir(bin);
      const answers = [
        ['*unit-paths*', 'TOKEN=hunter2'],
        ['*timespan*', 'us: hunter2'],
        ['*timestamp*', 'UNIX seconds: @hunter2'],
        ['*json*security*', '[{"name":"hunter2","description":"d","set":false,"exposure":null}]'],
        ['*security*', '-> Overall exposure level for a.service: 9.4 UNSAFE'],
      ].map(([args, answer]) => args + ") echo '" + answer + "';;").join('\\n');
      await writeFile(bin + '/systemd-analyze', '#!/bin/sh\\ncase "$*" in\\n' + answers + '\\nesac\\n', { mode: 0o755 });
      const odd = new systemd.SystemdAnalyze({ ...options, env: { PATH: bin + ':' + process.env.PATH } });
      for (const [call, says] of [
        [() => odd.unitPaths('--user'), /line 0/],
        [() => odd.timespan('1'), /field us/],
        [() => odd.timestamp('1'), /field UNIX seconds/],
        [() => odd.security({ name: 'a.service', text: '', manager: 'any' }), /row 0/],
      ])
        await assert.rejects(call, (error) => {
          assert.match(error.message, says);
          assert.ok(!error.stack.includes('hunter2'), error);
          return true;
        });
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
      'unitFiles() reads the folders of the manager that it is asked about, whatever their path, gives no name for a folder with no unit file, and rejects for --global',
    login: RUNNER,
    module: `
      const folder = '/home/runner/.config/systemd/user';
      await mkdir(folder, { recursive: true });
      await writeFile(folder + '/mine.service', '[Service]\\nExecStart=/bin/true\\n');
      const mine = { kind: 'file', path: folder + '/mine.service' };
      assert.deepEqual((await analyze.unitFiles('--user')).ids.get('mine.service'), mine);
      const system = await analyze.unitFiles('--system');
      assert.equal(system.ids.get('mine.service'), undefined);
      assert.equal(system.ids.get('systemd-journald.service').kind, 'file');

      const within = (path) => new systemd.SystemdAnalyze({ ...options, env: { ...process.env, SYSTEMD_UNIT_PATH: path } }).unitFiles('--user');
      for (const path of ['/tmp/a → b', '/tmp/a ← b, c', '/tmp/x\\u2028y']) {
        await mkdir(path);
        assert.deepEqual(await within(path), { ids: new Map(), aliases: new Map() });
        await writeFile(path + '/a@.service', '[Service]\\nExecStart=/bin/true\\n');
        assert.deepEqual(await within(path), {
          ids: new Map([['a@.service', { kind: 'file', path: path + '/a@.service' }]]),
          aliases: new Map([['a@.service', ['a@.service']]]),
        });
      }
      await assert.rejects(analyze.unitFiles('--global'), { name: 'ProgramFailedError', exitCode: 1 });
      const reason = new Error('enough');
      await assert.rejects(analyze.unitFiles('--user', { signal: AbortSignal.abort(reason) }), (error) => error === reason);
    `,
  },
  {
    outcome:
      'unitFiles() rejects for each line that it cannot read, with the number of the line and no text of it',
    login: RUNNER,
    module: `
      const bin = '/home/runner/bin';
      await mkdir(bin);
      const odd = new systemd.SystemdAnalyze({ ...options, env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
      for (const line of [
        'TOKEN=hunter2',
        '',
        'ids: a.service → hunter2',
        'ids: hunter2 → /etc/a.service',
        'ids: a.service ← /hunter2/a.service',
        'aliases: hunter2 ← a.service',
        'aliases: a.service ← hunter2',
        'aliases: a.service ← a.service, hunter2',
        'aliases: a.service → hunter2.service',
        'others: a.service → /hunter2/a.service',
      ]) {
        await writeFile(bin + '/answer', 'ids: a.service → /etc/a.service\\n' + line + '\\n');
        await writeFile(bin + '/systemd-analyze', '#!/bin/sh\\nexec cat ' + bin + '/answer\\n', { mode: 0o755 });
        await assert.rejects(odd.unitFiles('--user'), (error) => {
          assert.match(error.message, /line 1/, line);
          assert.ok(!error.stack.includes('hunter2'), error);
          return true;
        });
      }
    `,
  },
  {
    outcome:
      'each variable that moves the folders of unit files reaches systemd-analyze, and none of them reaches systemctl',
    login: RUNNER,
    module: `
      const names = ['SYSTEMD_UNIT_PATH', 'HOME', 'XDG_CONFIG_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_DATA_DIRS'];
      const base = { PATH: process.env.PATH, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
      for (const name of names) {
        const paths = await new systemd.SystemdAnalyze({ ...options, env: { ...base, [name]: '/moved' } }).unitPaths('--user');
        assert.ok(paths.some((path) => path.startsWith('/moved')), name + ': ' + paths);
      }
      const bin = '/home/runner/bin';
      await mkdir(bin);
      await writeFile(bin + '/systemctl', '#!/bin/sh\\nexec env\\n', { mode: 0o755 });
      const env = { ...base, ...Object.fromEntries(names.map((name) => [name, '/moved'])), PATH: bin + ':' + process.env.PATH };
      const got = await new systemd.Manager(['--user'], { ...options, env }).systemctl(['show']);
      assert.match(got, /^XDG_RUNTIME_DIR=/m);
      assert.ok(!got.includes('/moved'), got);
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
      'fileDescriptors() of a service of the machine, for a user: PermissionDeniedError',
    login: RUNNER,
    module: `
      await assert.rejects(analyze.fileDescriptors('--system', 'systemd-journald.service'), (error) => {
        assert.ok(error instanceof systemd.PermissionDeniedError, error);
        return true;
      });
    `,
  },
  {
    outcome:
      'startup() and fileDescriptors() with no user bus: ManagerUnavailableError',
    login: { User: 'runner', Env: [] },
    module: `
      for (const call of [() => analyze.startup('--user'), () => analyze.fileDescriptors('--user', 'a.service')])
        await assert.rejects(call, (error) => {
          assert.ok(error instanceof systemd.ManagerUnavailableError, error);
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

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    OUTCOMES.map((row) => ({ ...row, distribution })),
  ),
  ({ outcome, login, module, distribution }) =>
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
          import { access, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
          import * as systemd from '@zukhruf/systemd';
          // Docker gives the umask 0, and systemd warns about a file that everybody can write.
          process.umask(0o022);
          const options = { env: process.env, clock: globalThis };
          const analyze = new systemd.SystemdAnalyze(options);
          ${module}
        `,
      );
    }),
);
