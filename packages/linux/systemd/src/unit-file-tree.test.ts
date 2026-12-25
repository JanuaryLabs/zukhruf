import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DropInFile } from './drop-in-file.ts';
import type { Manager } from './manager.ts';
import { ServiceFile } from './service-file.ts';
import {
  DISTRIBUTIONS,
  ROOT,
  RUNNER,
  runProgram,
  startMachine,
} from './testing/machine.ts';
import {
  DropInFolders,
  UnitDirectory,
  checkedDropIns,
} from './unit-directory.ts';
import { SEARCHED, UnitFileTree } from './unit-file-tree.ts';

/** The folder `real`, and `far`, a path to it through 41 symlinks. That is one more than the kernel follows, so it refuses each path through `far`. One of 21 to 40 it refuses only now and then. */
async function farFolder() {
  await using resources = new AsyncDisposableStack();
  const { path } = resources.use(
    await new TemporaryFiles().directory('far-', {
      files: {
        'real/a.service': '[Service]\n',
        'real/a.service.d/10-a.conf': '[Unit]\n',
      },
    }),
  );
  const real = join(path, 'real');
  const far = join(path, 'far');
  await symlink('/dev/null', join(real, 'masked.service'));
  await symlink('itself.service', join(real, 'itself.service'));
  await symlink('circle.service.d', join(real, 'circle.service.d'));
  await symlink('chain/2', far);
  await mkdir(join(path, 'chain'));
  for (let link = 2; link <= 41; link++)
    await symlink(
      link === 41 ? '../real' : String(link + 1),
      join(path, 'chain', String(link)),
    );
  const owned = resources.move();
  return { real, far, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}

void test.each(
  [
    { name: 'a.service', there: 'file' },
    { name: 'masked.service', there: 'mask' },
    { name: 'itself.service', there: 'link' },
    { name: 'nope.service', there: 'nothing' },
  ] as const,
  ({ name, there }) =>
    test(`a look at ${name} rejects when the kernel refuses the path of its folder, and says ${there} when it does not`, async () => {
      // Arrange
      await using folder = await farFolder();

      // Act
      const found = await new UnitDirectory(folder.real).look(name);
      const refused = new UnitDirectory(folder.far).look(name);

      // Assert
      await assert.rejects(refused, { code: 'ELOOP' });
      assert.equal(found, there);
    }),
);

void test('a look at a drop-in rejects when the kernel refuses the path of its folder', async () => {
  // Arrange
  await using folder = await farFolder();
  const texts = checkedDropIns([
    { manager: 'any', unit: 'a.service', name: '10-a.conf', text: '' },
  ]);

  // Act
  const refused = new DropInFolders(folder.far).checkHidesNone(texts);

  // Assert
  await assert.rejects(refused, { code: 'ELOOP' });
});

void test('a folder of drop-ins that is a circle hides no drop-in, and none is written there', async () => {
  // Arrange
  await using folder = await farFolder();
  const texts = checkedDropIns([
    { manager: 'any', unit: 'circle.service', name: '10-a.conf', text: '' },
  ]);
  const folders = new DropInFolders(folder.real);

  // Act
  await folders.checkHidesNone(texts);
  const written = folders.write(texts, globalThis);

  // Assert
  await assert.rejects(written, { name: 'DropInLinkedError' });
});

/** What each module below starts with. The path of the tree has a space and two signs that systemd and a shell read. */
const PRELUDE = `
  import assert from 'node:assert/strict';
  import { execFileSync, spawnSync } from 'node:child_process';
  import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
  import { UnitFiles, UnitFileTree } from '@zukhruf/systemd';
  const scratch = await mkdtemp('/tmp/tree-');
  const options = { env: process.env, clock: globalThis };
  const root = scratch + '/my image:%n';
  await mkdir(root);
  const treeAt = (root, scope = '--system') => new UnitFileTree([scope, '--root=' + root], options);
  const tree = treeAt(root);
  const links = new UnitFiles(tree);
  const folder = root + '/etc/systemd/system';
  const wanted = (target) => '[Install]\\nWantedBy=' + target + '.target\\n';
  const service = (name, install = '') => ({ manager: 'any', name, text: '[Service]\\nExecStart=/bin/true\\n' + install });
  const write = async (path, text) => {
    await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
    await writeFile(path, text);
  };
  /** Each file and link below a folder, with what a link points at. A recursive readdir() of Node.js goes through a symlink to a folder, and in a long chain of them the kernel refuses that now and then. */
  const contents = async (folder, below = '') => {
    const found = [];
    for (const entry of await readdir(folder + '/' + below, { withFileTypes: true })) {
      const path = below + entry.name;
      if (entry.isDirectory()) found.push(...(await contents(folder, path + '/')));
      else found.push(path + (entry.isSymbolicLink() ? ' -> ' + (await readlink(folder + '/' + path)) : ''));
    }
    return found.toSorted();
  };
  const BROKEN = '[Install]\\nWantedBy=basic.target\\n[Broken\\n';
`;

/** Each module runs as root and as a user who owns the tree. */
const BEHAVIORS: { behavior: string; module: string }[] = [
  {
    behavior:
      'install() writes and enables, the same call changes nothing, and a new [Install] section leaves no link of the old one',
    module: `
      assert.equal(await tree.folder(), folder);
      assert.equal(await tree.folder({ runtime: true }), root + '/run/systemd/system');
      assert.deepEqual(await tree.installed(), []);
      const first = [service('a.service', wanted('timers')), service('b.service')];
      await tree.install(first);
      const whole = ['a.service', 'b.service', 'timers.target.wants/a.service -> /etc/systemd/system/a.service'];
      assert.deepEqual(await contents(folder), whole);
      assert.equal(await readFile(folder + '/a.service', 'utf8'), first[0].text);
      const before = await stat(folder + '/a.service');
      assert.equal(before.mode & 0o777, 0o644);
      await tree.install(first);
      assert.deepEqual(await contents(folder), whole);
      const { ino } = await stat(folder + '/a.service');
      assert.equal(ino, before.ino);
      await tree.install([service('a.service', wanted('basic'))]);
      assert.deepEqual(await contents(folder), ['a.service', 'b.service', 'basic.target.wants/a.service -> /etc/systemd/system/a.service']);
      await tree.install([service('a.service')]);
      assert.deepEqual(await contents(folder), ['a.service', 'b.service']);
      assert.deepEqual(await tree.installed(), ['a.service', 'b.service']);
    `,
  },
  {
    behavior:
      'each folder that install() and installDropIns() make has mode 0755 whatever the umask, and one that was there keeps its mode',
    module: `
      const modeOf = async (path) => ((await stat(path)).mode & 0o777).toString(8);
      for (const umask of [0o077, 0]) {
        const own = root + '/' + umask;
        await mkdir(own);
        await mkdir(own + '/etc', { mode: 0o710 });
        const whole = own + '/whole';
        await mkdir(whole + '/etc/systemd/system', { recursive: true, mode: 0o700 });
        process.umask(umask);
        await treeAt(whole).install([service('a.service')]);
        assert.equal(await modeOf(whole + '/etc/systemd/system'), '700');
        await treeAt(own).install([service('a.service')]);
        await treeAt(own).installDropIns([{ manager: 'any', unit: 'b.service', name: 'b.conf', text: '[Unit]\\n' }], { runtime: true });
        process.umask(0o022);
        const modes = {};
        for (const path of ['etc', 'etc/systemd', 'etc/systemd/system', 'run', 'run/systemd', 'run/systemd/system', 'run/systemd/system/b.service.d'])
          modes[path] = await modeOf(own + '/' + path);
        assert.deepEqual(modes, {
          etc: '710',
          'etc/systemd': '755',
          'etc/systemd/system': '755',
          run: '755',
          'run/systemd': '755',
          'run/systemd/system': '755',
          'run/systemd/system/b.service.d': '755',
        });
      }
    `,
  },
  {
    behavior:
      'uninstall() removes files and links, keeps drop-ins and what is not its own, and resolves when nothing is there',
    module: `
      await tree.uninstall(['a.service']);
      await tree.install([service('a.service', wanted('timers')), service('stays.service', wanted('timers'))]);
      await write(folder + '/a.service.d/10-a.conf', '');
      await links.mask(['shut.service']);
      await symlink('/srv/linked.service', folder + '/linked.service');
      await writeFile(folder + '/a.service.00000000-0000-4000-8000-000000000000.tmp', 'a draft that a kill left');
      await tree.uninstall(['a.service', 'shut.service', 'linked.service', 'nope.service', '../stays.service']);
      assert.deepEqual(await contents(folder), [
        'a.service.d/10-a.conf',
        'linked.service -> /srv/linked.service',
        'shut.service -> /dev/null',
        'stays.service',
        'timers.target.wants/stays.service -> /etc/systemd/system/stays.service',
      ]);
    `,
  },
  {
    behavior:
      'the enabled instances of a template follow its file, and one with a file of its own keeps its links',
    module: `
      const own = 't@a\\\\x2db.service';
      await tree.install([service('t@.service', wanted('timers')), service(own, wanted('timers'))]);
      const ownLink = 'timers.target.wants/' + own + ' -> /etc/systemd/system/' + own;
      assert.deepEqual(await contents(folder), ['t@.service', own, ownLink]);
      await links.enable(['t@one.service']);
      await tree.install([service('t@.service', wanted('basic'))]);
      assert.deepEqual(await contents(folder), ['basic.target.wants/t@one.service -> /etc/systemd/system/t@.service', 't@.service', own, ownLink]);
      await tree.uninstall(['t@.service']);
      assert.deepEqual(await contents(folder), [own, ownLink]);
    `,
  },
  {
    behavior:
      'install() rejects before anything changes for a mask, a link and a file that systemd reads first',
    module: `
      await links.mask(['mask.service']);
      await write(folder + '/empty.service', '');
      await symlink('/srv/link.service', folder + '/link.service');
      await write(folder + '/there.service', service('there.service').text);
      for (const place of ['etc/systemd/system.control', 'run/systemd/system.control', 'run/systemd/transient', 'run/systemd/generator.early'])
        await write(root + '/' + place + '/' + place.replaceAll('/', '-') + '.service', service('x').text);
      await write(root + '/etc/systemd/system.control/a.service.d/10-a.conf', '');
      await write(root + '/etc/systemd/system.attached/attached.service', service('x').text);
      const before = await contents(root);
      const good = service('good.service', wanted('timers'));
      for (const [unit, name] of [
        ['mask.service', 'UnitMaskedError'],
        ['empty.service', 'UnitMaskedError'],
        ['link.service', 'UnitLinkedError'],
        ['etc-systemd-system.control.service', 'UnitShadowedError'],
        ['run-systemd-system.control.service', 'UnitShadowedError'],
        ['run-systemd-transient.service', 'UnitShadowedError'],
        ['run-systemd-generator.early.service', 'UnitShadowedError'],
      ])
        await assert.rejects(tree.install([good, service(unit)]), { name, unit });
      await assert.rejects(tree.install([service('there.service')], { runtime: true }), { name: 'UnitShadowedError', by: folder + '/there.service' });
      const attached = root + '/etc/systemd/system.attached/attached.service';
      await assert.rejects(tree.install([service('attached.service')], { runtime: true }), { name: 'UnitShadowedError', by: attached });
      await assert.rejects(tree.install([good, good]), RangeError);
      await assert.rejects(tree.install([{ ...good, text: '' }]), RangeError);
      await assert.rejects(tree.install([service('../good.service')]), RangeError);
      await assert.rejects(
        tree.installDropIns([{ manager: 'any', unit: 'a.service', name: '10-a.conf', text: '' }]),
        { name: 'DropInShadowedError', by: root + '/etc/systemd/system.control/a.service.d/10-a.conf' },
      );
      const reason = new Error('stop');
      await assert.rejects(tree.install([good], { signal: AbortSignal.abort(reason) }), reason);
      assert.deepEqual(await contents(root), before);
    `,
  },
  {
    behavior:
      'a symlink that leads out of the tree rejects each call and nothing outside changes, and one inside the tree is followed',
    module: `
      const outside = scratch + '/outside';
      await write(outside + '/host.service', 'x');
      const dropIn = { unit: 'host.service', name: '10-a.conf' };
      for (const [name, at, target] of [['folder', 'etc/systemd/system', outside], ['parent', 'etc', outside], ['relative', 'etc/systemd/system', '../../../outside'], ['early', 'run/systemd/generator.early', outside], ['attached', 'etc/systemd/system.attached', outside]]) {
        const out = treeAt(scratch + '/' + name);
        const link = scratch + '/' + name + '/' + at;
        await mkdir(link.slice(0, link.lastIndexOf('/')), { recursive: true });
        await symlink(target, link);
        for (const call of [
          () => out.install([service('a.service')]),
          () => out.uninstall(['host.service']),
          () => out.installed(),
          () => out.installDropIns([{ ...dropIn, manager: 'any', text: '' }]),
          () => out.uninstallDropIns([dropIn]),
          () => out.installedDropIns(),
        ])
          await assert.rejects(call, { name: 'RangeError', message: 'The symlink "/' + at + '" leads out of the tree' });
      }
      assert.deepEqual(await contents(outside), ['host.service']);

      await mkdir(root + '/etc/systemd', { recursive: true });
      await mkdir(root + '/usr/units', { recursive: true });
      await symlink('../../usr/units', folder);
      await symlink(root, scratch + '/link');
      await treeAt(scratch + '/link').install([service('a.service', wanted('timers'))]);
      assert.deepEqual(await contents(root + '/usr/units'), ['a.service', 'timers.target.wants/a.service -> /etc/systemd/system/a.service']);
    `,
  },
  {
    behavior:
      'a folder of dependencies that is a symlink rejects an install, out of the tree and inside it',
    module: `
      const outside = scratch + '/outside';
      await mkdir(outside);
      await mkdir(folder, { recursive: true });
      await mkdir(root + '/usr/links', { recursive: true });
      // systemctl searches this one first, and the error names the folder behind it.
      await symlink('system', root + '/etc/systemd/system.control');
      for (const [kind, target] of [['wants', outside], ['requires', '/usr/links'], ['upholds', '../../../usr/links']]) {
        const link = folder + '/timers.target.' + kind;
        await symlink(target, link);
        const before = await contents(root);
        const refusal = { name: 'RangeError', message: '"/etc/systemd/system/timers.target.' + kind + '" in the tree is a symlink, and not a folder' };
        await assert.rejects(tree.install([service('a.service', wanted('timers'))]), refusal);
        await assert.rejects(tree.uninstall(['a.service']), refusal);
        await assert.rejects(links.state('a.service'), refusal);
        assert.deepEqual(await contents(root), before);
        await rm(link);
      }
      assert.deepEqual(await contents(outside), []);
    `,
  },
  {
    behavior:
      'a verb of UnitFiles rejects when a folder that systemctl writes leads out of the tree, and nothing outside changes',
    module: `
      const outside = scratch + '/outside';
      await write(outside + '/v.service.d/10-a.conf', '');
      for (const at of ['etc/systemd/system', 'run/systemd/system', 'etc/systemd/system.control', 'run/systemd/system.control', 'run/systemd/transient']) {
        const out = treeAt(scratch + '/' + at.replaceAll('/', '-'));
        const base = scratch + '/' + at.replaceAll('/', '-');
        await write(base + '/usr/lib/systemd/system/v.service', service('v.service', wanted('timers')).text);
        await write(base + '/usr/lib/systemd/system/v.target', '');
        await mkdir(base + '/' + at.slice(0, at.lastIndexOf('/')), { recursive: true });
        await symlink(outside, base + '/' + at);
        const files = new UnitFiles(out);
        for (const call of [
          () => files.mask(['m.service']),
          () => files.enable(['v.service']),
          () => files.enable(['v.service'], { runtime: true }),
          () => files.setDefaultTarget('v.target'),
          () => files.revert(['v.service']),
        ])
          await assert.rejects(call, { name: 'RangeError', message: 'The symlink "/' + at + '" leads out of the tree' });
      }
      assert.deepEqual(await contents(outside), ['v.service.d/10-a.conf']);
    `,
  },
  {
    behavior:
      'a symlink whose target is not there on this machine is no missing folder, and a circle of symlinks rejects too',
    module: `
      for (const [name, at, target, message] of [
        ['in-the-tree', 'etc/systemd/system', '/usr/local/image-units', 'The symlink "/etc/systemd/system" leads out of the tree'],
        ['parent', 'etc', '/usr/local/image-units', 'The symlink "/etc" leads out of the tree'],
        ['nowhere', 'etc', 'usr/nothing', 'The symlink "/etc" points at nothing in the tree'],
        ['circle', 'etc', 'etc', 'The symlinks at "/etc" go in a circle'],
        ['circle-of-two', 'etc', 'usr/one', 'The symlinks at "/usr/one" go in a circle'],
        ['circle-after-20', 'etc', 'usr/chain/2', 'The symlinks at "/usr/two" go in a circle'],
      ]) {
        const base = scratch + '/' + name;
        const out = treeAt(base);
        const old = base + '/usr/local/image-units/old.service';
        await write(old, service('old.service').text);
        await symlink('two', base + '/usr/one');
        await symlink('one', base + '/usr/two');
        await mkdir(base + '/usr/chain');
        for (let link = 2; link <= 20; link++) await symlink(link === 20 ? '../two' : String(link + 1), base + '/usr/chain/' + link);
        if (at.includes('/')) await mkdir(base + '/etc/systemd', { recursive: true });
        await symlink(target, base + '/' + at);
        for (const call of [
          () => out.installed(),
          () => out.uninstall(['old.service']),
          () => out.install([service('a.service')]),
          () => out.installDropIns([{ manager: 'any', unit: 'a.service', name: '10-a.conf', text: '' }]),
        ])
          await assert.rejects(call, { name: 'RangeError', message });
        assert.equal(await readFile(old, 'utf8'), service('old.service').text);
      }
    `,
  },
  {
    behavior:
      'a folder behind more than 15 symlinks rejects each call before anything changes, and one behind 15 is followed',
    module: `
      const FOLDER = 'etc/systemd/system';
      const VENDOR = 'usr/lib/systemd/system';
      const dropIn = { unit: 'on.service', name: '10-a.conf' };
      const linkOf = (target, name, folder = FOLDER) => target + '.target.wants/' + name + ' -> /' + folder + '/' + name;
      /** So many symlinks, the first one at a path below the base and the last one to the end below the base. */
      const chain = async (base, at, count, end) => {
        const members = 'chains/' + at.replaceAll('/', '-');
        await mkdir(base + '/' + members, { recursive: true });
        await mkdir(base + '/' + at.split('/').slice(0, -1).join('/'), { recursive: true });
        await symlink('../'.repeat(at.split('/').length - 1) + members + '/2', base + '/' + at);
        for (let link = 2; link <= count; link++)
          await symlink(link === count ? '../../' + end : String(link + 1), base + '/' + members + '/' + link);
      };
      const fill = async (base) => {
        await write(base + '/vendor/v.service', service('v.service', wanted('timers')).text);
        await mkdir(base + '/units/timers.target.wants', { recursive: true });
        for (const name of ['old.service', 'on.service']) {
          await write(base + '/units/' + name, service(name, wanted('timers')).text);
          await symlink('/' + FOLDER + '/' + name, base + '/units/timers.target.wants/' + name);
        }
      };
      for (const [name, folder, chains] of [
        ['written', FOLDER, [[FOLDER, 16, 'units']]],
        ['more than the kernel follows', FOLDER, [[FOLDER, 41, 'units']]],
        ['in two parts', FOLDER, [['etc', 8, 'top'], ['top/systemd/system', 8, 'units']]],
        ['read', VENDOR, [[VENDOR, 16, 'vendor']]],
        ['read, to nothing', VENDOR, [[VENDOR, 16, 'nothing']]],
      ]) {
        const base = scratch + '/' + name;
        await fill(base);
        for (const [at, count, end] of chains) await chain(base, at, count, end);
        const out = treeAt(base);
        const files = new UnitFiles(out);
        const before = await contents(base);
        for (const call of [
          () => out.installed(),
          () => out.install([service('a.service', wanted('timers'))]),
          () => out.uninstall(['old.service']),
          () => out.installDropIns([{ ...dropIn, manager: 'any', text: '' }]),
          () => out.uninstallDropIns([dropIn]),
          () => out.installedDropIns(),
          () => files.state('on.service'),
          () => files.enable(['v.service']),
          () => files.disable(['on.service']),
        ])
          await assert.rejects(call, { name: 'RangeError', message: 'The folder "/' + folder + '" in the tree is behind more than 15 symlinks' });
        assert.deepEqual(await contents(base), before);
      }

      const base = scratch + '/followed';
      await fill(base);
      await chain(base, FOLDER, 15, 'units');
      await chain(base, VENDOR, 15, 'vendor');
      const out = treeAt(base);
      await new UnitFiles(out).enable(['v.service']);
      assert.deepEqual(await out.installed(), ['old.service', 'on.service']);
      await out.install([service('old.service', wanted('basic')), service('a.service', wanted('timers'))]);
      await out.installDropIns([{ ...dropIn, manager: 'any', text: '' }]);
      assert.deepEqual(await out.installedDropIns(), [dropIn]);
      await out.uninstallDropIns([dropIn]);
      const kept = ['a.service', 'on.service', linkOf('timers', 'a.service'), linkOf('timers', 'on.service'), linkOf('timers', 'v.service', VENDOR)];
      assert.deepEqual(await contents(base + '/units'), [...kept, 'old.service', linkOf('basic', 'old.service')].toSorted());
      await out.uninstall(['old.service']);
      assert.deepEqual(await contents(base + '/units'), kept);
    `,
  },
  {
    behavior:
      'a folder that systemctl only reads rejects each call when a symlink leads it out of the tree or in a circle',
    module: `
      const outside = scratch + '/outside';
      await write(outside + '/host.service', service('host.service', wanted('timers')).text);
      const vendor = (kind) => ['usr/lib/systemd/' + kind, 'usr/local/lib/systemd/' + kind];
      const read = {
        '--system': [...vendor('system'), 'run/systemd/system.attached', 'run/systemd/generator', 'run/systemd/generator.late'],
        '--global': [...vendor('user'), 'usr/share/systemd/user', 'usr/local/share/systemd/user'],
      };
      for (const [scope, places] of Object.entries(read))
        for (const at of places) {
          const base = scratch + '/' + at.replaceAll('/', '-');
          await mkdir(base + '/' + at.slice(0, at.lastIndexOf('/')), { recursive: true });
          const out = treeAt(base, scope);
          const files = new UnitFiles(out);
          for (const [target, message] of [
            [outside, 'The symlink "/' + at + '" leads out of the tree'],
            [at.slice(at.lastIndexOf('/') + 1), 'The symlinks at "/' + at + '" go in a circle'],
          ]) {
            await symlink(target, base + '/' + at);
            const before = await contents(base);
            for (const call of [
              () => files.list([]),
              () => files.state('host.service'),
              () => files.enable(['host.service']),
              () => out.install([service('host.service', wanted('basic'))]),
              () => out.installed(),
            ])
              await assert.rejects(call, { name: 'RangeError', message });
            assert.deepEqual(await contents(base), before);
            await rm(base + '/' + at);
          }
        }
      assert.deepEqual(await contents(outside), ['host.service']);
    `,
  },
  {
    behavior:
      'a folder that systemctl only reads can be behind a symlink inside the tree or to nothing, and a folder of dependencies in it can be a symlink',
    module: `
      const text = service('v.service', wanted('timers')).text;
      await write(root + '/usr/units/v.service', text);
      await mkdir(root + '/usr/links');
      await symlink('../links', root + '/usr/units/timers.target.wants');
      await mkdir(root + '/usr/lib/systemd', { recursive: true });
      // The same symlink twice in one path is no circle.
      await symlink('units', root + '/usr/same');
      await symlink('../../same/../same', root + '/usr/lib/systemd/system');
      await symlink('../var/usrlocal', root + '/usr/local');
      await links.enable(['v.service']);
      assert.equal(await links.state('v.service'), 'enabled');
      await tree.install([service('v.service', wanted('basic'))]);
      assert.deepEqual(await contents(folder), ['basic.target.wants/v.service -> /etc/systemd/system/v.service', 'v.service']);
      assert.equal(await readFile(root + '/usr/units/v.service', 'utf8'), text);
    `,
  },
  {
    behavior:
      'a folder of drop-ins that is a symlink hides a drop-in of an install as the tree has it, and not as this machine does',
    module: `
      const dropIn = (unit) => [{ manager: 'any', unit, name: '10-a.conf', text: '[Unit]\\n' }];
      await write(scratch + '/drop-ins/10-a.conf', '');
      for (const [first, place] of [['system.control', {}], ['system', { runtime: true }]]) {
        const base = scratch + '/before-' + first;
        const before = base + '/etc/systemd/' + first;
        await write(base + '/usr/drop-ins/10-a.conf', '');
        await mkdir(before, { recursive: true });
        for (const [unit, target] of [['tree.service', '/usr/drop-ins'], ['relative.service', '../../../usr/drop-ins']]) {
          await symlink(target, before + '/' + unit + '.d');
          await assert.rejects(treeAt(base).installDropIns(dropIn(unit), place), { name: 'DropInShadowedError', by: before + '/' + unit + '.d/10-a.conf' });
        }
        await symlink(scratch + '/drop-ins', before + '/machine.service.d');
        await treeAt(base).installDropIns(dropIn('machine.service'), place);
        assert.deepEqual(await treeAt(base).installedDropIns(place), [{ unit: 'machine.service', name: '10-a.conf' }]);
      }
    `,
  },
  {
    behavior:
      'install() removes the old links of a unit of the vendor, of an instance that shared a template, and of a file that systemctl cannot parse',
    module: `
      const vendor = root + '/usr/lib/systemd/system';
      const names = ['moves.service', 'drops.service', 't@one.service'];
      for (const name of ['moves.service', 'drops.service', 't@.service']) await write(vendor + '/' + name, service(name, wanted('timers')).text);
      await write(vendor + '/broken.service', BROKEN);
      await links.enable(names);
      await symlink('/usr/lib/systemd/system/broken.service', folder + '/timers.target.wants/broken.service');
      await tree.install([
        service('moves.service', wanted('basic')),
        service('drops.service'),
        service('t@one.service', wanted('basic')),
        service('broken.service', wanted('basic')),
      ]);
      const moved = ['broken.service', 'moves.service', 't@one.service'];
      assert.deepEqual(await contents(folder), [
        ...moved.map((name) => 'basic.target.wants/' + name + ' -> /etc/systemd/system/' + name),
        ...[...moved, 'drops.service'],
      ].toSorted());
      assert.equal(await links.state('drops.service'), 'static');
    `,
  },
  {
    behavior:
      'a symlink of a unit is read in the terms of the tree: a mask, an empty file, and another name of the same file',
    module: `
      await write(root + '/usr/empty', '');
      await write(scratch + '/empty', '');
      await mkdir(folder, { recursive: true });
      for (const [unit, target, name] of [
        ['null.service', '/dev/null', 'UnitMaskedError'],
        ['empty.service', '/usr/empty', 'UnitMaskedError'],
        ['machine.service', scratch + '/empty', 'UnitLinkedError'],
      ]) {
        await symlink(target, folder + '/' + unit);
        await assert.rejects(tree.install([service(unit)]), { name, unit });
      }
      // The kernel follows 40 symlinks, so systemd finds no mask behind 41.
      for (const [unit, count, name] of [['mask-40.service', 40, 'UnitMaskedError'], ['mask-41.service', 41, 'UnitLinkedError']]) {
        await mkdir(root + '/usr/' + unit);
        await symlink('/usr/' + unit + '/2', folder + '/' + unit);
        for (let link = 2; link <= count; link++) await symlink(link === count ? '/dev/null' : String(link + 1), root + '/usr/' + unit + '/' + link);
        await assert.rejects(tree.install([service(unit)]), { name, unit });
        // systemd 259 changes no unit beside a symlink that is behind more than 31 others.
        await rm(folder + '/' + unit);
      }
      await mkdir(root + '/etc/systemd/system.control');
      for (const unit of ['same.service', 'other.service'])
        await symlink('/etc/systemd/system/same.service', root + '/etc/systemd/system.control/' + unit);
      await tree.install([service('same.service')]);
      await assert.rejects(tree.install([service('other.service')]), { name: 'UnitShadowedError', unit: 'other.service' });
    `,
  },
  {
    behavior:
      'uninstall() removes the links in the other place to a file that goes, and leaves a file there with its links',
    module: `
      const runtime = { runtime: true };
      const both = [service('both.service', wanted('timers'))];
      await tree.install([...both, service('gone.service', wanted('timers')), service('t@.service', wanted('timers'))], runtime);
      await tree.install(both);
      await links.enable(['gone.service', 't@one.service']);
      await tree.uninstall(['both.service', 'gone.service', 't@.service'], runtime);
      const kept = ['both.service', 'timers.target.wants/both.service -> /etc/systemd/system/both.service'];
      assert.deepEqual(await contents(root), kept.map((path) => 'etc/systemd/system/' + path));
      await tree.install([service('back.service', wanted('timers'))]);
      await links.enable(['back.service'], runtime);
      await tree.uninstall(['back.service', 'both.service']);
      assert.deepEqual(await contents(root), []);
      // With no preset file, a preset enables each unit, and hides that its links were gone.
      await write(root + '/usr/lib/systemd/system-preset/00.preset', 'disable *\\n');
      await tree.install(both, runtime);
      await tree.install(both);
      await tree.uninstall(['both.service'], runtime);
      assert.deepEqual(await contents(folder), kept);
    `,
  },
  {
    behavior:
      'a root that is not there has no files, and an install does not make it',
    module: `
      const missing = treeAt(scratch + '/missing');
      assert.deepEqual(await missing.installed(), []);
      assert.deepEqual(await missing.installedDropIns(), []);
      await missing.uninstall(['a.service']);
      await missing.uninstallDropIns([{ unit: 'a.service', name: '10-a.conf' }]);
      await assert.rejects(missing.install([service('a.service')]), { code: 'ENOENT' });
      await assert.rejects(missing.installDropIns([{ manager: 'any', unit: 'a.service', name: '10-a.conf', text: '' }]), { code: 'ENOENT' });
      await assert.rejects(stat(scratch + '/missing'), { code: 'ENOENT' });
    `,
  },
  {
    behavior:
      'a file that systemctl cannot parse is replaced by the next install and removed by an uninstall, with its links',
    module: `
      await tree.install([service('a.service', wanted('timers'))]);
      await writeFile(folder + '/a.service', BROKEN);
      await tree.install([service('a.service', wanted('basic'))]);
      const whole = ['a.service', 'basic.target.wants/a.service -> /etc/systemd/system/a.service'];
      assert.deepEqual(await contents(folder), whole);
      await assert.rejects(tree.install([service('b.service', BROKEN)]), { name: 'ProgramFailedError', stderr: /Invalid section header/ });
      await tree.uninstall(['b.service']);
      assert.deepEqual(await contents(folder), whole);
      await writeFile(folder + '/a.service', BROKEN);
      await tree.uninstall(['a.service']);
      assert.deepEqual(await contents(folder), []);
    `,
  },
  {
    behavior:
      'a unit of the vendor is enabled as the presets of the tree say when the file that replaced it goes',
    module: `
      const vendor = root + '/usr/lib/systemd';
      for (const name of ['on', 'off']) await write(vendor + '/system/' + name + '.service', service('x', wanted('timers')).text);
      await write(vendor + '/system-preset/00.preset', 'enable on.service\\ndisable *\\n');
      await tree.install([service('on.service', wanted('basic')), service('off.service', wanted('basic'))]);
      await tree.uninstall(['on.service', 'off.service']);
      assert.deepEqual(await contents(folder), ['timers.target.wants/on.service -> /usr/lib/systemd/system/on.service']);
    `,
  },
  {
    behavior:
      'the drop-ins of a tree are written, listed and removed, and none is enabled',
    module: `
      const files = [
        { manager: 'any', unit: 'a.service', name: '10-a.conf', text: wanted('timers') },
        { manager: 'any', unit: 'service', name: '10-all.conf', text: '' },
      ];
      const ids = files.map(({ unit, name }) => ({ unit, name }));
      await tree.install([service('a.service')]);
      await tree.installDropIns(files);
      await tree.installDropIns(files);
      assert.deepEqual(await contents(folder), ['a.service', 'a.service.d/10-a.conf', 'service.d/10-all.conf']);
      assert.deepEqual(await tree.installedDropIns(), ids);
      // systemctl reads it: without the drop-in, the unit is static.
      assert.equal(await links.state('a.service'), 'disabled');
      await tree.uninstallDropIns([...ids, { unit: 'b.service', name: '10-b.conf' }]);
      assert.equal(await links.state('a.service'), 'static');
      assert.deepEqual(await contents(folder), ['a.service']);
    `,
  },
  {
    behavior: 'an install and an uninstall with runtime use /run of the tree',
    module: `
      await tree.install([service('a.service', wanted('timers'))], { runtime: true });
      assert.deepEqual(await contents(root), ['run/systemd/system/a.service', 'run/systemd/system/timers.target.wants/a.service -> /run/systemd/system/a.service']);
      assert.deepEqual(await tree.installed({ runtime: true }), ['a.service']);
      assert.deepEqual(await tree.installed(), []);
      await tree.uninstall(['a.service'], { runtime: true });
      assert.deepEqual(await contents(root), []);
    `,
  },
  {
    behavior:
      '--global with a root uses the folder for the managers of users, where a --system tree finds nothing',
    module: `
      const users = treeAt(root, '--global');
      await users.install([service('a.service', wanted('default'))]);
      assert.deepEqual(await contents(root), ['etc/systemd/user/a.service', 'etc/systemd/user/default.target.wants/a.service -> /etc/systemd/user/a.service']);
      assert.equal(await new UnitFiles(users).state('a.service'), 'enabled');
      assert.equal(await links.state('a.service'), undefined);
      await assert.rejects(users.install([service('a.service')], { runtime: true }), { name: 'UnitShadowedError', by: root + '/etc/systemd/user/a.service' });
    `,
  },
  {
    behavior:
      'a verb that needs a manager is a ProgramFailedError with the words of systemctl',
    module: `
      for (const verb of ['start', 'show', 'cat'])
        await assert.rejects(tree.systemctl([verb, '--', 'a.service']), {
          name: 'ProgramFailedError',
          exitCode: 1,
          stderr: "Verb '" + verb + "' cannot be used with --root= or --image=.\\n",
        });
    `,
  },
  {
    behavior:
      'a call that is killed before or after any change of systemctl is finished by the same call',
    module: `
      const bin = scratch + '/bin';
      const counts = scratch + '/count';
      await write(bin + '/systemctl', [
        '#!/bin/sh',
        'case " $* " in *" is-enabled "*|*" list-unit-files "*) exec /usr/bin/systemctl "$@";; esac',
        'echo change >> ' + counts,
        'n=$(grep -c change ' + counts + ')',
        '[ "before$n" = "$(cat ' + scratch + '/kill)" ] && kill -9 $PPID && exit 1',
        '/usr/bin/systemctl "$@"; code=$?',
        '[ "after$n" = "$(cat ' + scratch + '/kill)" ] && kill -9 $PPID',
        'exit $code',
      ].join('\\n'));
      execFileSync('chmod', ['755', bin + '/systemctl']);
      const call = (path, verb, input) =>
        spawnSync('node', ['--input-type=module', '-e', \`
          import { UnitFileTree } from '@zukhruf/systemd';
          const tree = new UnitFileTree(['--system', '--root=' + process.argv[1]], { env: { PATH: process.argv[2] }, clock: globalThis });
          await tree[process.argv[3]](JSON.parse(process.argv[4]));
        \`, root, path, verb, JSON.stringify(input)], { cwd: '/opt/program', encoding: 'utf8' });
      const old = [service('a.service', wanted('timers')), service('drops.service', wanted('timers')), service('t@.service', wanted('timers')), service('t@own.service', wanted('timers'))];
      const next = [service('a.service', wanted('basic')), service('drops.service'), service('t@.service', wanted('basic')), service('t@own.service', wanted('timers'))];
      const names = ['a.service', 'drops.service', 't@.service'];
      const run = async (verb, input, kill) => {
        await rm(root, { recursive: true });
        await mkdir(root);
        await tree.install(old);
        await links.enable(['t@one.service']);
        await rm(counts, { force: true });
        await writeFile(scratch + '/kill', kill);
        const { signal } = call(bin + ':' + process.env.PATH, verb, input);
        const again = call(process.env.PATH, verb, input);
        assert.equal(again.status, 0, again.stderr);
        return { isKilled: signal === 'SIGKILL', end: await contents(root) };
      };
      for (const [verb, input, changes] of [['install', next, 3], ['uninstall', names, 2]]) {
        const whole = await run(verb, input, 'never');
        assert.equal(whole.isKilled, false);
        for (let change = 1; change <= changes; change++)
          for (const moment of ['before', 'after'])
            assert.deepEqual(await run(verb, input, moment + change), { isKilled: true, end: whole.end }, verb + ' ' + moment + change);
      }
    `,
  },
];

void test.each(
  DISTRIBUTIONS.flatMap((distribution) =>
    BEHAVIORS.flatMap((row) =>
      [ROOT, RUNNER].map((login) => ({ ...row, login, distribution })),
    ),
  ),
  ({ behavior, module, login, distribution }) =>
    test(`${behavior}, as ${login.User}, on systemd ${distribution.release}`, async (t) => {
      // Arrange
      await using machine = await startMachine(distribution, t.signal);

      // Act and assert
      await runProgram(machine, login, PRELUDE + module);
    }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`--global with no root installs for each user of the machine, and only root may, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    const head = `
      import assert from 'node:assert/strict';
      import { readFile } from 'node:fs/promises';
      import { UnitFiles, UnitFileTree } from '@zukhruf/systemd';
      const tree = new UnitFileTree(['--global'], { env: process.env, clock: globalThis });
      const file = { manager: 'any', name: 'each.service', text: '[Service]\\nExecStart=/bin/true\\n[Install]\\nWantedBy=default.target\\n' };
      assert.equal(await tree.folder(), '/etc/systemd/user');
    `;

    // Act and assert
    // With the root /, an absolute link leads to where it says.
    await runProgram(
      machine,
      ROOT,
      `
      import { execFileSync } from 'node:child_process';
      import { symlink } from 'node:fs/promises';
      // With what the distribution has in it. mv(1), because rename(2) refuses a folder of a lower layer of the image.
      execFileSync('mv', ['/etc/systemd/user', '/etc/units-of-users'], { stdio: 'inherit' });
      await symlink('/etc/units-of-users', '/etc/systemd/user');
    `,
    );
    await runProgram(
      machine,
      RUNNER,
      `${head}
      await assert.rejects(tree.install([file]), { name: 'PermissionDeniedError' });
      assert.deepEqual(await tree.installed(), []);
    `,
    );
    await runProgram(machine, ROOT, `${head} await tree.install([file]);`);
    await runProgram(
      machine,
      RUNNER,
      `${head}
      assert.deepEqual(await tree.installed(), ['each.service']);
      // systemctl may not take the link away, and that comes before the write.
      await assert.rejects(tree.install([{ ...file, text: '# changed\\n' + file.text }]), { name: 'ProgramFailedError', stderr: /Permission denied/ });
      assert.equal(await readFile('/etc/units-of-users/each.service', 'utf8'), file.text);
      assert.equal(await new UnitFiles(tree).state('each.service'), 'enabled');
    `,
    );
  }),
);

void test.each(DISTRIBUTIONS, (distribution) =>
  test(`a tree knows each folder that systemd searches, in its order, on systemd ${distribution.release}`, async (t) => {
    // Arrange
    await using machine = await startMachine(distribution, t.signal);
    const [system, user] = [SEARCHED.system, SEARCHED.user].map((folders) =>
      folders.map(({ path }) => `/${path}`),
    );

    // Act and assert
    await runProgram(
      machine,
      ROOT,
      `
      import assert from 'node:assert/strict';
      import { execFileSync } from 'node:child_process';
      // SYSTEMD_UNIT_PATH would replace the folders, so the environment is empty.
      const searched = (scope) =>
        execFileSync('/usr/bin/systemd-analyze', [scope, 'unit-paths'], { encoding: 'utf8', env: {} }).trimEnd().split('\\n');
      assert.deepEqual(
        { system: searched('--system'), user: searched('--global') },
        ${JSON.stringify({ system, user })},
      );
    `,
    );
  }),
);

void test('what a tree cannot do does not compile', () => {
  const options = { env: {}, clock: globalThis };
  const service = { Type: 'exec', ExecStart: ['/bin/true'] } as const;
  const forEach = new ServiceFile({
    manager: 'any',
    name: 'a.service',
    Service: service,
  });
  const forSystem = new ServiceFile({
    manager: 'system',
    name: 'b.service',
    Service: { ...service, User: 'nobody' },
  });
  const dropIn = new DropInFile({
    manager: 'system',
    unit: 'a.service',
    name: 'a.conf',
    Service: { User: 'nobody' },
  });
  type Tree = UnitFileTree<readonly ['--system', '--root=/srv/image']>;
  const isManager: Tree extends Manager ? true : false = false;
  const calls = (
    system: Tree,
    users: UnitFileTree<readonly ['--global', '--root=/srv/image']>,
  ) => [
    system.install([forEach, forSystem]),
    system.installDropIns([dropIn]),
    users.install([forEach]),
    // @ts-expect-error The file is for a system manager.
    users.install([forSystem]),
    // @ts-expect-error The drop-in is for a system manager.
    users.installDropIns([dropIn]),
    // @ts-expect-error An install needs a file.
    system.install([]),
    // @ts-expect-error No file of a scope can be installed.
    system.uninstall(['a.scope']),
  ];
  const targets = () => [
    // @ts-expect-error A system with no root is the machine: that is SystemManager.
    new UnitFileTree(['--system'], options),
    // @ts-expect-error A user has a folder of their own only with a manager: that is UserManager.
    new UnitFileTree(['--user', '--root=/srv/image'], options),
    // @ts-expect-error systemctl reads a relative path from the folder of the process.
    new UnitFileTree(['--system', '--root=image'], options),
  ];
  assert.deepEqual(
    [isManager, typeof calls, typeof targets],
    [false, 'function', 'function'],
  );
});
