import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { ProgramFailedError, UnitMaskedError } from './errors.ts';
import type { Systemctl } from './manager.ts';
import type { CancelOptions } from './program.ts';
import {
  DISTRIBUTIONS,
  type Login,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import { UnitFiles } from './unit-files.ts';

/** The files of a machine that only root can write: a generator, and a policy for the presets of each manager. */
const MACHINE_FILES = ['system', 'user'].flatMap((manager) => [
  {
    path: `/etc/systemd/${manager}-generators/test`,
    data: '#!/bin/sh\nprintf "[Service]\\nExecStart=/bin/true\\n" > "$1/generated.service"\n',
    mode: 0o755,
  },
  {
    path: `/etc/systemd/${manager}-preset/00-test.preset`,
    data: 'disable unwanted.service\nignore ignored.service\nenable *\n',
    mode: 0o644,
  },
]);

/** What each module below starts with. */
const PRELUDE = `
  import assert from 'node:assert/strict';
  import { execFileSync } from 'node:child_process';
  import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
  import { Manager, PermissionDeniedError, ManagerUnavailableError, ProgramFailedError, UnitFiles, UnitMaskedError, UnitNotFoundError } from '@zukhruf/systemd';
  const scope = process.getuid() === 0 ? '--system' : '--user';
  const [folder, runtime, vendor] =
    scope === '--system'
      ? ['/etc/systemd/system', '/run/systemd/system', '/usr/lib/systemd/system']
      : ['/home/runner/.config/systemd/user', '/run/user/1001/systemd/user', '/usr/lib/systemd/user'];
  await mkdir(folder, { recursive: true });
  const managerOf = (scope) => new Manager([scope], { env: process.env, clock: globalThis });
  const manager = managerOf(scope);
  const files = new UnitFiles(manager);
  const WANTED = '[Install]\\nWantedBy=timers.target\\n';
  const write = (path, install) =>
    writeFile(path, '[Service]\\nExecStart=/bin/sleep 600\\n' + install, { mode: 0o644 });
  const linkAt = async (path) => {
    try {
      return await readlink(path);
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  };
`;

/** Each module runs once as root, for the system manager, and once as a user, for the manager of that user. */
const BEHAVIORS: { behavior: string; module: string }[] = [
  {
    behavior: 'state() gives each word of is-enabled, whatever its exit code',
    module: `
      const outside = await mkdtemp('/tmp/outside-');
      for (const name of ['enabled', 'at-runtime', 'disabled', 'worker@']) await write(folder + '/' + name + '.service', WANTED);
      for (const name of ['linked', 'linked-at-runtime']) await write(outside + '/' + name + '.service', WANTED);
      await write(folder + '/static.service', '');
      await write(folder + '/aliased.service', '[Install]\\nAlias=other.service\\n');
      await write(folder + '/indirect.service', '[Install]\\nAlso=disabled.service\\n');
      await symlink('/nowhere/dangling.service', folder + '/dangling.service');
      await symlink('loop.service', folder + '/loop.service');
      await manager.systemctl(['daemon-reload']);
      await files.enable(['enabled.service', 'aliased.service', 'worker@one.service']);
      await files.enable(['at-runtime.service'], { runtime: true });
      await files.link([outside + '/linked.service']);
      await files.link([outside + '/linked-at-runtime.service'], { runtime: true });
      await files.mask(['masked.service']);
      await files.mask(['masked-at-runtime.service'], { runtime: true });
      execFileSync('systemd-run', [scope, '--no-ask-password', '--quiet', '--remain-after-exit', '--unit=transient', 'true']);
      const states = {};
      for (const name of ['enabled', 'at-runtime', 'linked', 'linked-at-runtime', 'other', 'masked', 'masked-at-runtime', 'static', 'indirect', 'disabled', 'generated', 'transient', 'worker@', 'worker@one', 'worker@two', 'dangling', 'nope'])
        states[name] = await files.state(name + '.service');
      assert.deepEqual(states, {
        enabled: 'enabled',
        'at-runtime': 'enabled-runtime',
        linked: 'linked',
        'linked-at-runtime': 'linked-runtime',
        other: 'alias',
        masked: 'masked',
        'masked-at-runtime': 'masked-runtime',
        static: 'static',
        indirect: 'indirect',
        disabled: 'disabled',
        generated: 'generated',
        transient: 'transient',
        'worker@': 'indirect',
        'worker@one': 'enabled',
        'worker@two': 'disabled',
        dangling: undefined,
        nope: undefined,
      });
      await assert.rejects(files.state('loop.service'), (error) => {
        assert.ok(error instanceof ProgramFailedError, error);
        assert.equal(error.exitCode, 1);
        assert.match(error.stderr, /Too many levels of symbolic links/);
        return true;
      });
      assert.deepEqual(await files.list(['loop.service', 'dangling.service']), [
        { name: 'dangling.service', state: 'bad', preset: 'enabled' },
        { name: 'loop.service', state: 'bad', preset: 'enabled' },
      ]);
    `,
  },
  {
    behavior:
      'list() gives the files that fit a pattern, each file for no pattern, and [] for a pattern that fits none',
    module: `
      for (const name of ['wanted', 'unwanted', 'ignored']) await write(folder + '/' + name + '.service', WANTED);
      await write(folder + '/aliased.service', '[Install]\\nAlias=other.service\\n');
      await files.enable(['aliased.service']);
      await files.mask(['shut.service']);
      assert.deepEqual(await files.list(['*wanted.service', 'ignored.service', 'other.service', 'shut.service', 'timers.target']), [
        { name: 'ignored.service', state: 'disabled', preset: 'ignored' },
        { name: 'other.service', state: 'alias', preset: undefined },
        { name: 'shut.service', state: 'masked', preset: 'enabled' },
        { name: 'unwanted.service', state: 'disabled', preset: 'disabled' },
        { name: 'wanted.service', state: 'disabled', preset: 'enabled' },
        { name: 'timers.target', state: 'static', preset: undefined },
      ]);
      const names = (await files.list([])).map(({ name }) => name);
      for (const name of ['wanted.service', 'timers.target', 'basic.target']) assert.ok(names.includes(name), name);
      assert.deepEqual(await files.list(['nope*']), []);
    `,
  },
  {
    behavior: 'list() and state() give a running scope as transient',
    module: `
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      const scoped = spawn('systemd-run', [scope, '--no-ask-password', '--quiet', '--scope', '--unit=running', 'sh', '-c', 'echo started; exec sleep 600'], { stdio: ['ignore', 'pipe', 'inherit'] });
      try {
        await once(scoped.stdout, 'data');
        const running = { name: 'running.scope', state: 'transient', preset: undefined };
        assert.deepEqual(await files.list(['running.scope']), [running]);
        assert.deepEqual((await files.list([])).filter(({ name }) => name === 'running.scope'), [running]);
        assert.equal(await files.state('running.scope'), 'transient');
        assert.equal(await files.state('nope.scope'), undefined);
      } finally {
        scoped.kill();
      }
    `,
  },
  {
    behavior:
      'enable(), reenable() and disable() make and remove the symlinks of [Install], and start nothing',
    module: `
      const path = folder + '/job.service';
      const wants = (at, target) => linkAt(at + '/' + target + '.wants/job.service');
      await write(path, WANTED);
      await files.enable(['job.service']);
      assert.equal(await wants(folder, 'timers.target'), path);
      assert.equal(await wants(runtime, 'timers.target'), undefined);
      assert.match(await manager.systemctl(['show', '--property=ActiveState', '--', 'job.service']), /=inactive\\n/);
      await write(path, '[Install]\\nWantedBy=basic.target\\n');
      await files.reenable(['job.service']);
      assert.equal(await wants(folder, 'timers.target'), undefined);
      assert.equal(await wants(folder, 'basic.target'), path);
      await files.enable(['job.service'], { runtime: true });
      assert.equal(await wants(runtime, 'basic.target'), path);
      await files.disable(['job.service']);
      assert.equal(await wants(folder, 'basic.target'), undefined);
      assert.equal(await wants(runtime, 'basic.target'), path);
      await files.disable(['job.service'], { runtime: true });
      assert.equal(await wants(runtime, 'basic.target'), undefined);
      await write(folder + '/plain.service', '');
      await files.enable(['plain.service']);
      assert.equal(await files.state('plain.service'), 'static');
    `,
  },
  {
    behavior:
      'addWants() and addRequires() put a unit in the folder of the target, with no [Install] section',
    module: `
      const path = folder + '/helper.service';
      await write(path, '');
      await files.addWants('timers.target', ['helper.service']);
      await files.addRequires('basic.target', ['helper.service'], { runtime: true });
      assert.equal(await linkAt(folder + '/timers.target.wants/helper.service'), path);
      assert.equal(await linkAt(runtime + '/basic.target.requires/helper.service'), path);
    `,
  },
  {
    behavior:
      'link() and mask() refuse a symlink that is in the way, and replace it with force',
    module: `
      const outside = await mkdtemp('/tmp/outside-');
      for (const name of ['a', 'b']) {
        await mkdir(outside + '/' + name);
        await write(outside + '/' + name + '/tool.service', WANTED);
      }
      const at = folder + '/tool.service';
      await files.link([outside + '/a/tool.service']);
      await assert.rejects(files.link([outside + '/b/tool.service']), ProgramFailedError);
      assert.equal(await linkAt(at), outside + '/a/tool.service');
      await files.link([outside + '/b/tool.service'], { force: true });
      assert.equal(await linkAt(at), outside + '/b/tool.service');
      await assert.rejects(files.mask(['tool.service']), ProgramFailedError);
      await files.mask(['tool.service'], { force: true });
      assert.equal(await linkAt(at), '/dev/null');
      await files.unmask(['tool.service']);
      assert.equal(await linkAt(at), undefined);
      await write(at, WANTED);
      await assert.rejects(files.mask(['tool.service'], { force: true }), /already exists/);
      await files.mask(['tool.service'], { runtime: true });
      assert.equal(await linkAt(runtime + '/tool.service'), '/dev/null');
      assert.equal(await files.state('tool.service'), 'disabled');
      await files.unmask(['tool.service'], { runtime: true });
      assert.equal(await linkAt(runtime + '/tool.service'), undefined);
    `,
  },
  {
    behavior:
      'revert() removes the drop-ins and the mask of a unit with a vendor, and keeps the file or the mask of one without',
    module: `
      const dropIn = folder + '/timers.target.d/x.conf';
      await mkdir(folder + '/timers.target.d');
      await writeFile(dropIn, '[Unit]\\nDescription=x\\n', { mode: 0o644 });
      await files.mask(['timers.target']);
      await files.revert(['timers.target']);
      assert.equal(await linkAt(folder + '/timers.target'), undefined);
      await assert.rejects(readFile(dropIn), { code: 'ENOENT' });
      const ownDropIn = folder + '/own.service.d/x.conf';
      await write(folder + '/own.service', '');
      await mkdir(folder + '/own.service.d');
      await writeFile(ownDropIn, '[Unit]\\nDescription=x\\n', { mode: 0o644 });
      await files.revert(['own.service']);
      await assert.rejects(readFile(ownDropIn), { code: 'ENOENT' });
      await readFile(folder + '/own.service');
      await files.mask(['shut.service']);
      await files.revert(['shut.service']);
      assert.equal(await linkAt(folder + '/shut.service'), '/dev/null');
    `,
  },
  {
    behavior:
      'setDefaultTarget() makes the symlink that defaultTarget() reads, and replaces the old one',
    module: `
      const at = folder + '/default.target';
      await rm(at, { force: true });
      await files.setDefaultTarget('timers.target');
      assert.equal(await linkAt(at), vendor + '/timers.target');
      assert.equal(await files.defaultTarget(), 'timers.target');
      await files.setDefaultTarget('basic.target');
      assert.equal(await linkAt(at), vendor + '/basic.target');
    `,
  },
  {
    behavior: 'preset() and presetAll() follow the policy of the machine',
    module: `
      const enabled = async () => {
        const names = [];
        for (const name of ['wanted', 'unwanted', 'ignored'])
          if ((await files.state(name + '.service')) === 'enabled') names.push(name);
        return names;
      };
      const all = ['wanted.service', 'unwanted.service', 'ignored.service'];
      for (const name of all) await write(folder + '/' + name, WANTED);
      await files.enable(['unwanted.service', 'ignored.service']);
      await files.preset(all, { only: 'enable' });
      assert.deepEqual(await enabled(), ['wanted', 'unwanted', 'ignored']);
      await files.preset(all, { only: 'disable' });
      assert.deepEqual(await enabled(), ['wanted', 'ignored']);
      await files.disable(['wanted.service']);
      await files.enable(['unwanted.service']);
      await files.preset(all);
      assert.deepEqual(await enabled(), ['wanted', 'ignored']);
      await files.disable(['wanted.service']);
      await files.presetAll({ only: 'enable' });
      assert.deepEqual(await enabled(), ['wanted', 'ignored']);
    `,
  },
  {
    behavior:
      'a verb that needs a file names the unit that has none, or a mask, and any other failure stays a ProgramFailedError',
    module: `
      await write(folder + '/there.service', WANTED);
      await write(folder + '/invalid.service', '[Install]\\nWantedBy=not a unit\\n');
      await files.mask(['shut.service', 'shut.target']);
      const fails = (call, type, unit) =>
        assert.rejects(call, (error) => {
          assert.equal(error.constructor, type, error);
          assert.equal(error.unit, unit);
          assert.equal(error.exitCode, 1);
          return true;
        });
      await fails(files.enable(['there.service', 'nope.service']), UnitNotFoundError, 'nope.service');
      await fails(files.disable(['nope.service']), UnitNotFoundError, 'nope.service');
      await fails(files.reenable(['nope.service']), UnitNotFoundError, 'nope.service');
      await fails(files.preset(['nope.service']), UnitNotFoundError, 'nope.service');
      await fails(files.addWants('nope.target', ['there.service']), UnitNotFoundError, 'nope.target');
      await fails(files.addRequires('timers.target', ['nope.service']), UnitNotFoundError, 'nope.service');
      await fails(files.setDefaultTarget('nope.target'), UnitNotFoundError, 'nope.target');
      await fails(files.enable(['shut.service']), UnitMaskedError, 'shut.service');
      await fails(files.reenable(['shut.service']), UnitMaskedError, 'shut.service');
      await fails(files.addWants('shut.target', ['there.service']), UnitMaskedError, 'shut.target');
      await fails(files.setDefaultTarget('shut.target'), UnitMaskedError, 'shut.target');
      await files.disable(['shut.service']);
      await files.preset(['shut.service']);
      await files.disable(['shut.service', 'nope.service']);
      await files.preset(['shut.service', 'nope.service']);
      await files.preset(['shut.service'], { only: 'enable' });
      await fails(files.preset(['shut.service'], { only: 'disable' }), UnitMaskedError, 'shut.service');
      await fails(files.enable(['shut.service', 'nope.service']), UnitMaskedError, 'shut.service');
      await fails(files.reenable(['shut.service', 'nope.service']), UnitNotFoundError, 'nope.service');
      await fails(files.reenable(['there.service', 'shut.service']), UnitMaskedError, 'shut.service');
      await fails(files.enable(['invalid.service']), ProgramFailedError, undefined);
    `,
  },
  {
    behavior:
      'link() names the unit whose mask is in the way, and any other failure stays a ProgramFailedError',
    module: `
      const outside = await mkdtemp('/tmp/outside-');
      for (const name of ['shut', 'shut-at-runtime']) await write(outside + '/' + name + '.service', WANTED);
      await files.mask(['shut.service', 'gone.service']);
      await files.mask(['shut-at-runtime.service', 'gone-at-runtime.service'], { runtime: true });
      const fails = (call, type, unit) =>
        assert.rejects(call, (error) => {
          assert.equal(error.constructor, type, error);
          assert.equal(error.unit, unit);
          return true;
        });
      await fails(files.link([outside + '/shut.service']), UnitMaskedError, 'shut.service');
      await fails(files.link([outside + '/shut-at-runtime.service'], { runtime: true }), UnitMaskedError, 'shut-at-runtime.service');
      await fails(files.link([outside + '/nope.service']), ProgramFailedError, undefined);
      await fails(files.link([outside + '/notes.txt']), ProgramFailedError, undefined);
      await fails(files.link([outside + '/gone-at-runtime.service']), ProgramFailedError, undefined);
      await fails(files.link([outside + '/gone.service'], { runtime: true }), ProgramFailedError, undefined);
      await fails(files.link([outside + '/gone.service'], { force: true }), ProgramFailedError, undefined);
      await fails(files.link([outside + '/gone.service']), UnitMaskedError, 'gone.service');
    `,
  },
];

const NO_BUS: Login = { User: 'runner', Env: [] };

const REFUSALS: { behavior: string; login: Login; module: string }[] = [
  {
    behavior:
      'a user reads the unit files of the system manager, and a change is a PermissionDeniedError',
    login: RUNNER,
    module: `
      const system = new UnitFiles(managerOf('--system'));
      assert.equal(await system.state('timers.target'), 'static');
      for (const change of [
        () => system.enable(['timers.target']),
        () => system.mask(['timers.target']),
        () => system.setDefaultTarget('timers.target'),
        () => system.presetAll(),
      ])
        await assert.rejects(change, PermissionDeniedError);
    `,
  },
  {
    behavior:
      'with no user bus, a question and a change are a ManagerUnavailableError',
    login: NO_BUS,
    module: `
      for (const call of [
        () => files.state('timers.target'),
        () => files.list([]),
        () => files.defaultTarget(),
        () => files.enable(['timers.target']),
      ])
        await assert.rejects(call, ManagerUnavailableError);
    `,
  },
];

void test.each(
  DISTRIBUTIONS.flatMap((distribution) => [
    ...BEHAVIORS.map((row) => ({
      ...row,
      distribution,
      logins: [ROOT, RUNNER],
    })),
    ...REFUSALS.map(({ login, ...row }) => ({
      ...row,
      distribution,
      logins: [login],
    })),
  ]),
  ({ behavior, module, logins, distribution }) =>
    test(`${behavior}, on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);
      await machine.writeFiles(MACHINE_FILES);

      // Act and assert
      for (const login of logins)
        await runProgram(machine, login, PRELUDE + module);
    }),
);

void test('each call gives systemctl its verb, the options that the caller chose, "--" and the names, and the signal', async () => {
  // Arrange
  const calls: string[] = [];
  const { signal } = new AbortController();
  const place: Systemctl = {
    systemctl(args, options?: CancelOptions) {
      assert.equal(options?.signal, signal);
      calls.push(args.join(' '));
      const answers: Record<string, string> = {
        'list-unit-files': '[]\n',
        'is-enabled': 'static\n',
        'get-default': 'timers.target\n',
      };
      return Promise.resolve(answers[args[0]] ?? '');
    },
  };
  const files = new UnitFiles(place);
  const both = { runtime: true, force: true, signal } as const;

  // Act
  await files.list(['a*', 'b.timer'], { signal });
  await files.state('-.mount', { signal });
  await files.enable(['-.mount', 'b.timer'], { signal });
  await files.enable(['a.service'], both);
  await files.disable(['a.service'], { runtime: true, signal });
  await files.reenable(['a.service'], both);
  await files.mask(['a.service'], both);
  await files.unmask(['a.service'], { runtime: true, signal });
  await files.link(['/x/a.service'], both);
  await files.preset(['a.service'], { ...both, only: 'enable' });
  await files.presetAll({ only: 'disable', signal });
  await files.presetAll({ signal });
  await files.revert(['a.service'], { signal });
  await files.addWants('t.target', ['a.service', 'b.timer'], both);
  await files.addRequires('t.target', ['a.service'], { signal });
  await files.defaultTarget({ signal });
  await files.setDefaultTarget('t.target', { signal });

  // Assert
  assert.deepEqual(calls, [
    'list-unit-files --output=json -- a* b.timer',
    'is-enabled -- -.mount',
    'enable -- -.mount b.timer',
    'enable --runtime --force -- a.service',
    'disable --runtime -- a.service',
    'reenable --runtime --force -- a.service',
    'mask --runtime --force -- a.service',
    'unmask --runtime -- a.service',
    'link --runtime --force -- /x/a.service',
    'preset --runtime --force --preset-mode=enable-only -- a.service',
    'preset-all --preset-mode=disable-only',
    'preset-all',
    'revert -- a.service',
    'add-wants --runtime --force -- t.target a.service b.timer',
    'add-requires -- t.target a.service',
    'get-default',
    'set-default -- t.target',
  ]);
});

void test('a mask is why enable() and a disable-only preset() failed, and never why disable() or a preset() in another mode did', async () => {
  // Arrange
  const exit = {
    program: 'systemctl',
    args: [],
    exitCode: 1,
    stdout: '',
    stderr: 'Refusing to operate on linked unit file loop.service',
  } as const;
  const failure = new ProgramFailedError(exit);
  const masked = new ProgramFailedError({
    ...exit,
    stdout: 'masked\n',
    stderr: '',
  });
  const files = new UnitFiles({
    systemctl: ([verb]) =>
      Promise.reject(verb === 'is-enabled' ? masked : failure),
  });

  // Act
  const reasons = await Promise.allSettled([
    files.enable(['a.service']),
    files.disable(['a.service']),
    files.preset(['a.service']),
    files.preset(['a.service'], { only: 'enable' }),
    files.preset(['a.service'], { only: 'disable' }),
  ]);

  // Assert
  const maskedError = new UnitMaskedError(failure, 'a.service');
  assert.deepEqual(reasons, [
    { status: 'rejected', reason: maskedError },
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: maskedError },
  ]);
});

void test.each(['not-found', 'masked'], (word) =>
  test(`a verb that fails with nothing on stderr stays a ProgramFailedError and asks about no name, also when is-enabled would say ${word}`, async () => {
    // Arrange
    const exit = {
      program: 'systemctl',
      args: [],
      exitCode: 1,
      stdout: '',
      stderr: '',
    } as const;
    const failure = new ProgramFailedError(exit);
    const answer = new ProgramFailedError({ ...exit, stdout: `${word}\n` });
    const verbs: string[] = [];
    const files = new UnitFiles({
      systemctl: ([verb]) => {
        verbs.push(verb);
        return Promise.reject(verb === 'is-enabled' ? answer : failure);
      },
    });

    // Act
    const reasons = await Promise.allSettled([
      files.enable(['a.service']),
      files.disable(['a.service']),
      files.reenable(['a.service']),
      files.preset(['a.service'], { only: 'disable' }),
      files.addWants('a.target', ['a.service']),
      files.addRequires('a.target', ['a.service']),
      files.setDefaultTarget('a.target'),
      files.link(['/x/a.service']),
    ]);

    // Assert
    const asked = [
      'enable',
      'disable',
      'reenable',
      'preset',
      'add-wants',
      'add-requires',
      'set-default',
      'link',
    ];
    assert.deepEqual(verbs, asked);
    assert.deepEqual(
      reasons,
      asked.map(() => ({ status: 'rejected', reason: failure })),
    );
  }),
);

void test('an answer that the package does not know rejects with the question, and without the answer', async () => {
  // Arrange
  const files = new UnitFiles({
    systemctl: () => Promise.resolve('surprise\n'),
  });

  // Act
  const state = files.state('a.service');
  const target = files.defaultTarget();

  // Assert
  await Promise.all([
    assert.rejects(state, {
      name: 'Error',
      message: 'systemctl gave an unknown word for is-enabled of a.service',
    }),
    assert.rejects(target, {
      name: 'Error',
      message: 'systemctl gave no name of a target for get-default',
    }),
  ]);
});

void test('what systemctl refuses or ignores does not compile', () => {
  const refused = (files: UnitFiles) => [
    // @ts-expect-error "Too few arguments."
    files.enable([]),
    // @ts-expect-error No file of a scope can be installed.
    files.enable(['a.scope']),
    // @ts-expect-error `is-enabled` has no word for a file that is `bad`.
    files.state('a.service').then((state) => state === 'bad'),
    // @ts-expect-error A name has the suffix of its type.
    files.state('a'),
    // @ts-expect-error Only a target is a default.
    files.setDefaultTarget('a.service'),
    // @ts-expect-error `set-default` ignores `--force`.
    files.setDefaultTarget('a.target', { force: true }),
    // @ts-expect-error `set-default` ignores `--runtime`.
    files.setDefaultTarget('a.target', { runtime: true }),
    // @ts-expect-error Only a target gets a unit.
    files.addWants('a.service', ['b.service']),
    // @ts-expect-error A linked file has an absolute path.
    files.link(['a.service']),
    // @ts-expect-error `disable` has nothing to force.
    files.disable(['a.service'], { force: true }),
    // @ts-expect-error `revert` works on both folders.
    files.revert(['a.service'], { runtime: true }),
    // @ts-expect-error An option that is off is absent.
    files.enable(['a.service'], { runtime: false }),
    // @ts-expect-error A start is a job of the unit, not a change of its files.
    files.enable(['a.service'], { now: true }),
    // @ts-expect-error Absent: both.
    files.preset(['a.service'], { only: 'full' }),
  ];
  assert.equal(typeof refused, 'function');
});
