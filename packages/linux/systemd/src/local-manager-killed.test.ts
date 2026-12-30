import { test } from '@testrig/parameterized';

import { Behaviors } from './testing/local-manager-rows.ts';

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

const BEHAVIORS = new Behaviors([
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
]);

void test.each(BEHAVIORS.cases(), (behavior) =>
  test(behavior.title, (t) => behavior.prove(t.signal)),
);
