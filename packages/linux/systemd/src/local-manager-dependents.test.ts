import { test } from '@testrig/parameterized';

import { Behaviors, CALLER } from './testing/local-manager-rows.ts';
import { DEBIAN, ROOT, UBUNTU } from './testing/machine.ts';

/** A changed door.socket stops door.service, and with it each unit here that requires it. */
const TRANSIENT = `
  ${CALLER}
  import { execFileSync } from 'node:child_process';
  const door = (port) => file('door.socket', '[Socket]\\nListenStream=127.0.0.1:' + port + '\\n' + WANTED);
  const DOOR = 'Requires=door.service\\nAfter=door.service\\n';
  const putOutside = async (name, unit = '') => {
    await put(name, withUnit(name, DOOR + unit, '').text);
    await new Service(manager, name).start();
  };
  /** Starts gone.service with systemd-run. systemd forgets it when it stops. */
  const runTransient = (...program) =>
    execFileSync('systemd-run', [isRoot ? '--system' : '--user', '--unit=gone.service', '-p', 'Requires=door.service', '-p', 'After=door.service', ...program], { stdio: 'pipe' });
  /** One that systemd keeps after its stop, as failed, until a reset-failed. */
  const runFailing = async () => {
    runTransient('/bin/sh', '-c', 'trap "exit 3" TERM; touch ' + scratch + '/trapped; while :; do sleep 0.1; done');
    await waitFor(async () => assert.ok(await isThere(scratch + '/trapped')));
  };
  /** A oneshot service of the call that failed since its install, so the next one starts it. */
  const failedOnce = async (...others) => {
    const once = file('once.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sh -c "echo ran >> ' + scratch + '/once.service; test ! -e ' + scratch + '/broken"\\n' + WANTED);
    await manager.install([once, ...others]);
    await writeFile(scratch + '/broken', '');
    await assert.rejects(new Service(manager, 'once.service').start(), ProgramFailedError);
    assert.equal(await stateOf('once.service'), 'failed enabled');
    return once;
  };
  /** Does this between the last question of an install and its first start. */
  const beforeStart = (work) => {
    const systemctl = manager.systemctl.bind(manager);
    let isFirst = true;
    manager.systemctl = async (args, options) => {
      if (args[0] === 'start' && isFirst) {
        isFirst = false;
        await work(systemctl);
      }
      return systemctl(args, options);
    };
  };
`;

const BEHAVIORS = new Behaviors([
  {
    behavior:
      'an install that stops a service resolves when a transient unit required it, and starts the unit file that required it too, and a oneshot service of the call once',
    module: `
      ${TRANSIENT}
      const once = await failedOnce(door(7310), sleeper('door.service', ''));
      await rm(scratch + '/broken');
      await putOutside('own.service');
      runTransient('/bin/sleep', '600');
      const before = await runs('once.service');

      await assert.doesNotReject(manager.install([door(7311), once]), 'the install');

      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.equal(await stateOf('own.service'), 'active static');
      assert.equal((await factsOf('gone.service')).LoadState, 'not-found');
      assert.equal(await runs('once.service'), before + 1);
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'install() starts a transient unit again that failed when the install stopped it, also after a call that ended there',
    module: `
      ${TRANSIENT}
      await manager.install([door(7312), sleeper('door.service', '')]);
      await runFailing();
      const { InvocationID } = await factsOf('gone.service');
      await rm(scratch + '/trapped');

      await assert.doesNotReject(manager.install([door(7313)]), 'the install');

      const after = await factsOf('gone.service');
      assert.equal(after.ActiveState, 'active');
      assert.notEqual(after.InvocationID, InvocationID);
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);

      await waitFor(async () => assert.ok(await isThere(scratch + '/trapped')));
      const { systemctl } = manager;
      manager.systemctl = async (args, options) => {
        const stdout = await systemctl.call(manager, args, options);
        if (args[0] === 'stop') throw new Error('ended after the stop');
        return stdout;
      };
      await assert.rejects(manager.install([door(7314)]), /ended after the stop/);
      manager.systemctl = systemctl;
      assert.equal((await factsOf('gone.service')).ActiveState, 'failed');
      await assert.doesNotReject(manager.install([door(7314)]), 'the install after one that ended');
      assert.equal((await factsOf('gone.service')).ActiveState, 'active');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'install() leaves a unit file down that needs a transient unit which is gone, also over another unit, and starts the others',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      await manager.install([door(7320), withUnit('door.service', free, '')]);
      await putOutside('own.service', free);
      for (const [index, relation] of ['Requires=', 'BindsTo=', 'Requisite='].entries()) {
        runTransient('/bin/sleep', '600');
        await putOutside('needs.service', free + 'After=gone.service\\n' + relation + 'gone.service');
        await putOutside('behind.service', free + 'After=needs.service\\nRequires=needs.service');

        await assert.doesNotReject(manager.install([door(7321 + index)]), relation);

        assert.equal(await stateOf('door.socket'), 'active enabled', relation);
        assert.equal(await stateOf('own.service'), 'active static', relation);
        for (const name of ['needs.service', 'behind.service']) assert.equal(await stateOf(name), 'inactive static', relation + name);
        assert.deepEqual(await readdir(kept), ['lock'], relation);
      }
    `,
  },
  {
    behavior:
      'install() starts a unit outside the call again while its Requisite= unit runs, although what that one requires is gone, and leaves it down when that one cannot start',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      await manager.install([door(7350), withUnit('door.service', free, '')]);
      await put('lost.service', sleeper('lost.service', '').text);
      await put('runs.service', withUnit('runs.service', 'Requires=lost.service', '').text);
      await new Service(manager, 'runs.service').start();
      await rm(folder + '/lost.service');
      await putOutside('needs.service', free + 'After=runs.service\\nRequisite=runs.service');
      const { InvocationID } = await factsOf('needs.service');
      assert.equal((await factsOf('lost.service')).LoadState, 'not-found');

      await assert.doesNotReject(manager.install([door(7351)]), 'the install');

      assert.equal(await stateOf('needs.service'), 'active static');
      assert.notEqual((await factsOf('needs.service')).InvocationID, InvocationID);
      assert.deepEqual(await readdir(kept), ['lock']);

      runTransient('/bin/sleep', '600');
      await putOutside('between.service', free + 'After=gone.service\\nRequires=gone.service');
      await putOutside('asks.service', free + 'After=between.service\\nRequisite=between.service');

      await assert.doesNotReject(manager.install([door(7352)]), 'the install that stops the Requisite= unit too');

      for (const name of ['between.service', 'asks.service']) assert.equal(await stateOf(name), 'inactive static', name);
      assert.equal(await stateOf('needs.service'), 'active static');
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);

      // systemd starts nothing that names a unit with no file, also while that one runs.
      await rm(folder + '/runs.service');
      await manager.reload();

      await assert.doesNotReject(manager.install([door(7353)]), 'the install while the Requisite= unit runs without its file');

      assert.equal((await factsOf('runs.service')).ActiveState, 'active');
      assert.equal(await stateOf('needs.service'), 'inactive static');
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'install() starts a transient unit again whose program failed before it, while a command of that unit still runs',
    module: `
      ${TRANSIENT}
      await manager.install([door(7400), withUnit('door.service', 'StartLimitIntervalSec=0', '')]);
      // Ends with 0 at a stop too. Else the stop makes the unit fail, and systemd keeps it for that.
      await writeFile(scratch + '/hold.sh', 'trap "exit 0" TERM\\nwhile test ! -e ' + scratch + '/go; do sleep 0.1; done\\n');
      await writeFile(scratch + '/once.sh', 'test -e ' + scratch + '/ran && exec sleep 600\\ntouch ' + scratch + '/ran\\nexit 4\\n');
      const { systemctl } = manager;
      for (const [index, { command, state }] of [
        { command: 'ExecStopPost=', state: 'deactivating' },
        { command: 'ExecStartPost=', state: 'activating' },
      ].entries()) {
        for (const name of ['ran', 'go']) await rm(scratch + '/' + name, { force: true });
        runTransient('--no-block', '-p', command + '/bin/sh ' + scratch + '/hold.sh', '/bin/sh', scratch + '/once.sh');
        const gone = new Service(manager, 'gone.service');
        await waitFor(async () => assert.deepEqual({ ...(await gone.show(['ActiveState', 'Result'])) }, { ActiveState: state, Result: 'exit-code' }));
        const { InvocationID } = await factsOf('gone.service');
        manager.systemctl = async (args, options) => {
          if (args[0] === 'stop') await writeFile(scratch + '/go', '');
          return systemctl.call(manager, args, options);
        };

        await assert.doesNotReject(manager.install([door(7401 + index)]), command);

        manager.systemctl = systemctl;
        const after = await factsOf('gone.service');
        assert.deepEqual([after.LoadState, after.ActiveState], ['loaded', 'active'], command);
        assert.notEqual(after.InvocationID, InvocationID, command);
        assert.equal(await stateOf('door.socket'), 'active enabled', command);
        assert.deepEqual(await readdir(kept), ['lock'], command);
        await gone.stop();
      }
    `,
  },
  {
    runs: [
      { distribution: DEBIAN, login: ROOT },
      { distribution: UBUNTU, login: ROOT },
    ],
    behavior:
      'install() starts the units again that its stop took down and that name each other in Requisite=, in whatever order systemd gives them',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      const b = 'After=b.service\\nRequisite=b.service';
      const shapes = [
        { shape: 'a pair', units: { 'b.service': '', 'needs.service': b } },
        { shape: 'a pair with no order', units: { 'b.service': '', 'needs.service': 'Requisite=b.service' } },
        { shape: 'a chain', units: { 'c.service': '', 'b.service': 'After=c.service\\nRequisite=c.service', 'needs.service': b } },
        { shape: 'one that a third one starts', units: { 'b.service': 'RefuseManualStart=yes', 'c.service': 'Wants=b.service', 'needs.service': b } },
        { shape: 'one that a third one requires', units: { 'b.service': 'RefuseManualStart=yes', 'c.service': 'Requires=b.service', 'needs.service': b } },
      ];
      // systemd 259 starts such a pair in one of its two orders only, and nothing says in which.
      if (Number.parseInt((await manager.show(['Version'])).Version) >= 263)
        shapes.push({ shape: 'two that name each other', units: { 'b.service': 'Requisite=needs.service', 'needs.service': 'Requisite=b.service' } });
      await manager.install([door(7410), withUnit('door.service', free, '')]);
      const { systemctl } = manager;
      let port = 7410;
      for (const { shape, units } of shapes) {
        const names = Object.keys(units);
        for (const [name, unit] of Object.entries(units)) await put(name, withUnit(name, free + DOOR + unit, '').text);
        // systemd gives these names in an order of its own that varies, so each order is forced.
        for (const order of [names, names.toReversed()]) {
          await manager.systemctl(['start', '--', 'door.service', ...names.filter((name) => units[name] !== 'RefuseManualStart=yes')]);
          for (const name of names) assert.equal(await stateOf(name), 'active static', shape + ', before, ' + name);
          let forced = 0;
          manager.systemctl = async (args, options) => {
            const stdout = await systemctl.call(manager, args, options);
            if (args.at(-1) !== 'door.service' || !args.includes('--property=RequiredBy')) return stdout;
            forced++;
            assert.deepEqual(stdout.trim().replace('RequiredBy=', '').split(' ').toSorted(), names.toSorted());
            return 'RequiredBy=' + order.join(' ') + '\\n';
          };
          const label = shape + ': ' + order.join(' ');

          await assert.doesNotReject(manager.install([door(++port)]), label);

          manager.systemctl = systemctl;
          assert.ok(forced > 0, label);
          for (const name of names) assert.equal(await stateOf(name), 'active static', label + ', ' + name);
          assert.equal(await stateOf('door.socket'), 'active enabled', label);
          assert.deepEqual(await readdir(kept), ['lock'], label);
        }
        await manager.systemctl(['stop', '--', ...names]);
        for (const name of names) await rm(folder + '/' + name);
        await manager.reload();
      }

      const ofCall = withUnit('needs.service', free + DOOR + b);
      await putOutside('b.service', free);
      await manager.install([ofCall]);
      await assert.doesNotReject(manager.install([door(++port), ofCall]), 'a unit of the call that names one outside it');
      assert.equal(await stateOf('b.service'), 'active static');
      assert.equal(await stateOf('needs.service'), 'active enabled');
    `,
  },
  {
    behavior:
      'install() asks systemd the same number of questions for each unit that a chain of Requires= or Requisite= gets',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      const { systemctl } = manager;
      for (const relation of ['Requires', 'Requisite']) {
        const asked = [];
        for (const length of [3, 6, 9]) {
          const chain = (seconds) => Array.from({ length }, (_, index) => {
            const before = 'link' + (index - 1) + '.service';
            return withUnit('link' + index + '.service', free + (index === 0 ? '' : relation + '=' + before + '\\nAfter=' + before), WANTED, seconds);
          });
          await manager.install(chain(600));
          let questions = 0;
          manager.systemctl = (args, options) => {
            if (args[0] === 'show') questions++;
            return systemctl.call(manager, args, options);
          };

          await manager.install(chain(700));

          manager.systemctl = systemctl;
          asked.push(questions);
          await manager.uninstall(chain(700).map(({ name }) => name));
        }
        const [three, six, nine] = asked;
        assert.ok(six > three, relation + ': ' + asked.join(' '));
        assert.equal(nine - six, six - three, relation + ': ' + asked.join(' '));
      }
    `,
  },
  {
    behavior:
      'install() leaves a unit outside the call down whose Requisite= unit stays down, with each unit that needs it, and starts the others',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      await manager.install([door(7430), withUnit('door.service', free, '')]);
      await putOutside('own.service', free);
      for (const [index, unit] of ['After=door.service\\nRequisite=door.service', DOOR + 'RefuseManualStart=yes'].entries()) {
        await put('b.service', withUnit('b.service', free + unit, '').text);
        await put('starter.service', withUnit('starter.service', free + 'Wants=b.service', '').text);
        await new Service(manager, 'starter.service').start();
        await putOutside('needs.service', free + 'After=b.service\\nRequisite=b.service');
        await putOutside('behind.service', free + 'After=needs.service\\nRequires=needs.service');
        await putOutside('asks.service', free + 'After=needs.service\\nRequisite=needs.service');
        const down = ['b.service', 'needs.service', 'behind.service', 'asks.service'];
        for (const name of down) assert.equal(await stateOf(name), 'active static', unit + name);

        await assert.doesNotReject(manager.install([door(7431 + index)]), unit);

        assert.equal(await stateOf('door.socket'), 'active enabled', unit);
        assert.equal(await stateOf('own.service'), 'active static', unit);
        for (const name of down) assert.equal(await stateOf(name), 'inactive static', unit + name);
        assert.deepEqual(await readdir(kept), ['lock'], unit);
        await new Service(manager, 'starter.service').stop();
      }

      // The start of starter.service would start b.service, but what that one requires is gone.
      runTransient('/bin/sleep', '600');
      await put('b.service', withUnit('b.service', free + DOOR + 'RefuseManualStart=yes\\nAfter=gone.service\\nRequires=gone.service', '').text);
      await putOutside('starter.service', free + 'Wants=b.service');
      await putOutside('needs.service', free + 'After=b.service\\nRequisite=b.service');

      await assert.doesNotReject(manager.install([door(7433)]), 'a Requisite= unit that needs one which is gone');

      assert.equal(await stateOf('starter.service'), 'active static');
      for (const name of ['b.service', 'needs.service']) assert.equal(await stateOf(name), 'inactive static', name);
      assert.equal(await stateOf('door.socket'), 'active enabled');

      // Only starter.service would start b.service, and it stays down itself.
      await put('z.service', withUnit('z.service', free + 'After=door.service\\nRequisite=door.service', '').text);
      await put('b.service', withUnit('b.service', free + DOOR + 'RefuseManualStart=yes', '').text);
      await new Service(manager, 'z.service').start();
      await put('starter.service', withUnit('starter.service', free + DOOR + 'Wants=b.service\\nAfter=z.service\\nRequisite=z.service', '').text);
      await new Service(manager, 'starter.service').restart();
      await new Service(manager, 'needs.service').start();

      await assert.doesNotReject(manager.install([door(7434)]), 'a Requisite= unit that only a unit which stays down starts');

      for (const name of ['z.service', 'starter.service', 'b.service', 'needs.service']) assert.equal(await stateOf(name), 'inactive static', name);
      assert.equal(await stateOf('door.socket'), 'active enabled');

      // A unit of the call is not left out.
      await put('starter.service', withUnit('starter.service', free + DOOR + 'Wants=b.service', '').text);
      const ofCall = withUnit('needs.service', free + DOOR + 'After=b.service\\nRequisite=b.service');
      await new Service(manager, 'starter.service').restart();
      await manager.install([ofCall]);
      await new Service(manager, 'starter.service').stop();
      await assert.rejects(manager.install([door(7435), ofCall]), (error) => error instanceof ProgramFailedError && error.exitCode === 1);
    `,
  },
  {
    behavior:
      'install() starts a unit outside the call again that requires a unit which still runs, although the Requisite= unit of that one failed',
    module: `
      ${TRANSIENT}
      await manager.install([door(7440), sleeper('door.service', '')]);
      await put('asked.service', sleeper('asked.service', '').text);
      await put('runs.service', withUnit('runs.service', 'After=asked.service\\nRequisite=asked.service', '').text);
      for (const name of ['asked.service', 'runs.service']) await new Service(manager, name).start();
      await putOutside('needs.service', 'After=runs.service\\nRequires=runs.service');
      await manager.systemctl(['kill', '--signal=KILL', '--', 'asked.service']);
      await until('asked.service', 'failed static');
      assert.equal(await stateOf('runs.service'), 'active static');
      const { InvocationID } = await factsOf('needs.service');

      await assert.doesNotReject(manager.install([door(7441)]), 'the install');

      assert.equal(await stateOf('needs.service'), 'active static');
      assert.notEqual((await factsOf('needs.service')).InvocationID, InvocationID);
      assert.equal(await stateOf('door.socket'), 'active enabled');
    `,
  },
  // One test for each shape, because each has four installs of up to ten units.
  ...[
    {
      shape: 'a pair',
      units: `[unit('b.service', ''), ...between, unit('needs.service', b)]`,
    },
    {
      shape: 'one that a third one requires',
      units: `[unit('b.service', '', ''), unit('c.service', 'Requires=b.service'), ...between, unit('needs.service', b)]`,
    },
    {
      shape: 'with a oneshot service',
      units: `[once, unit('b.service', ''), ...between, unit('needs.service', b + '\\nRequires=once.service\\nAfter=once.service')]`,
    },
    {
      shape: 'one that the stop of a socket takes down',
      units: `[socket(''), unit('door.service', '', ''), unit('b.service', DOOR, ''), unit('c.service', 'Requires=b.service'), ...between, unit('needs.service', b)]`,
    },
    {
      shape: 'a socket that needs one, with its service',
      units: `[socket('Requisite=b.service'), unit('door.service', ''), ...between, unit('b.service', '')]`,
    },
    {
      shape: 'a socket that needs one, with its service that requires it',
      units: `[socket('Requisite=b.service'), unit('door.service', 'Requires=b.service'), ...between, unit('b.service', '')]`,
    },
    {
      shape: 'a socket that needs one which a third one requires',
      units: `[socket('Requisite=b.service'), unit('door.service', ''), unit('c.service', 'Requires=b.service'), ...between, unit('b.service', '')]`,
    },
    {
      shape: 'a socket that needs one which only its service starts',
      units: `[socket('Requisite=b.service'), unit('door.service', 'Requires=b.service'), ...between, unit('b.service', '', '')]`,
    },
    {
      shape:
        'a socket that needs one which only its service starts and takes down',
      units: `[socket('Requisite=b.service'), unit('door.service', 'Requires=b.service'), ...between, unit('b.service', 'PartOf=door.service', '')]`,
    },
    {
      shape:
        'a socket that needs one which only its service of another name starts',
      units: `[socket('Requisite=b.service\\n[Socket]\\nService=other.service'), unit('other.service', 'Requires=b.service'), ...between, unit('b.service', '', '')]`,
    },
    {
      shape: 'two that name each other',
      units: `[unit('b.service', 'Requisite=needs.service'), ...between, unit('needs.service', 'Requisite=b.service')]`,
    },
  ].map(({ shape, units }) => ({
    runs: [{ distribution: UBUNTU, login: ROOT }],
    behavior: `install() of a unit and of the unit that it names in Requisite= resolves in whatever order the caller gives the files, and a oneshot service that one of them requires runs once: ${shape}`,
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      const b = 'After=b.service\\nRequisite=b.service';
      const unit = (name, text, install = WANTED) => (seconds) => withUnit(name, free + text, install, seconds);
      // systemd 259 queues the names of the one restart one by one, and a oneshot service that ends before the last one is queued runs again (ADR 0010). On a loaded host, 1 s was too short for nine names.
      const once = (seconds) => file('once.service', '[Service]\\nType=oneshot\\nExecStart=/bin/sh -c "sleep 10; echo ran >> ' + scratch + '/once.service"\\n# ' + seconds + '\\n' + WANTED);
      const socket = (text) => (seconds) => file('door.socket', '[Unit]\\n' + text + '\\n' + door(7000 + seconds).text);
      // systemd 259 fails the unit only when it looks before the other one is in the queue. These come between the two, so it does.
      const between = Array.from({ length: 6 }, (_, index) => unit('between' + index + '.service', ''));
      const units = ${units};
      for (const order of [units, units.toReversed()]) {
        const names = order.map((unitOf) => unitOf(600).name);
        let ran = await runs('once.service');
        // The first install finds each unit down, and the second one finds it running.
        for (const seconds of [600, 700]) {
          const label = names.join(' ') + ', ' + seconds;

          await assert.doesNotReject(manager.install(order.map((unitOf) => unitOf(seconds))), label);

          for (const name of names) {
            if (name === 'once.service') assert.equal(await runs(name), ++ran, label);
            else assert.equal(await stateOf(name), order.find((unitOf) => unitOf(600).name === name)(600).text.includes('[Install]') ? 'active enabled' : 'active static', label + ', ' + name);
          }
          assert.deepEqual(await readdir(kept), ['lock'], label);
        }
        await manager.uninstall(names);
      }
    `,
  })),
  {
    behavior:
      'install() after a call that was aborted while the stop of a unit outside it still waits leaves that unit down when its Requisite= unit failed',
    module: `
      ${TRANSIENT}
      await manager.install([door(7450), sleeper('door.service', '')]);
      await put('asked.service', sleeper('asked.service', '').text);
      await new Service(manager, 'asked.service').start();
      // With no order between the two, door.service is down before it.
      await put('outside.service', withUnit('outside.service', 'Requires=door.service\\nAfter=asked.service\\nRequisite=asked.service', '').text);
      await new Service(manager, 'outside.service').start();
      // systemd stops it before outside.service.
      await put('slow.service', withUnit('slow.service', 'PartOf=outside.service\\nAfter=outside.service', '').text + 'ExecStop=/bin/sleep 5\\n');
      await new Service(manager, 'slow.service').start();
      await manager.systemctl(['kill', '--signal=KILL', '--', 'asked.service']);
      await until('asked.service', 'failed static');
      const ending = new AbortController();
      const first = assert.rejects(manager.install([door(7451)], { signal: ending.signal }), (error) => error === ending.signal.reason);
      await until('slow.service', 'deactivating static');
      await until('door.service', 'inactive static');
      ending.abort();
      await first;
      assert.equal(await stateOf('outside.service'), 'active static');

      await assert.doesNotReject(manager.install([door(7451)]), 'the install');

      await until('outside.service', 'inactive static');
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);
    `,
  },
  {
    behavior:
      'installs in a row start a transient unit again past its start limit, one that another unit names and one that fails at each stop',
    module: `
      ${TRANSIENT}
      const LIMIT = ['-p', 'StartLimitIntervalSec=1h', '-p', 'StartLimitBurst=2'];
      await manager.install([door(7360), withUnit('door.service', 'StartLimitIntervalSec=0', '')]);
      const installs = async (kind, port) => {
        for (const index of [0, 1, 2]) {
          const { InvocationID } = await factsOf('gone.service');
          await assert.doesNotReject(manager.install([door(port + index)]), kind + ', install ' + index);
          const after = await factsOf('gone.service');
          assert.equal(after.ActiveState, 'active', kind);
          assert.notEqual(after.InvocationID, InvocationID, kind);
          assert.deepEqual(await readdir(kept), ['lock'], kind);
        }
      };

      runTransient(...LIMIT, '/bin/sleep', '600');
      await put('keeper.service', withUnit('keeper.service', 'Wants=gone.service', '').text);
      await new Service(manager, 'keeper.service').start();
      await installs('is named', 7361);

      await new Service(manager, 'keeper.service').stop();
      await rm(folder + '/keeper.service');
      await manager.reload();
      await new Service(manager, 'gone.service').stop();
      runTransient(...LIMIT, '-p', 'KillSignal=SIGKILL', '/bin/sleep', '600');
      await installs('fails at its stop', 7365);
    `,
  },
  {
    behavior:
      'installs in a row start a transient timer again past its start limit when another unit names it',
    module: `
      ${TRANSIENT}
      await manager.install([door(7380), withUnit('door.service', 'StartLimitIntervalSec=0', '')]);
      const properties = ['Requires=door.service', 'After=door.service', 'StartLimitIntervalSec=1h', 'StartLimitBurst=2'];
      execFileSync('systemd-run', [isRoot ? '--system' : '--user', '--unit=tick', '--on-calendar=yearly', ...properties.map((property) => '--timer-property=' + property), '/bin/true'], { stdio: 'pipe' });
      await put('keeper.service', withUnit('keeper.service', 'Wants=tick.timer', '').text);
      await new Service(manager, 'keeper.service').start();

      for (const index of [1, 2, 3]) {
        await assert.doesNotReject(manager.install([door(7380 + index)]), 'install ' + index);
        assert.equal((await factsOf('tick.timer')).ActiveState, 'active', 'install ' + index);
        assert.deepEqual(await readdir(kept), ['lock'], 'install ' + index);
      }
    `,
  },
  {
    behavior:
      'install() rejects when a transient unit that a call left down is failed and at its start limit, and that unit stays in memory',
    module: `
      ${TRANSIENT}
      await manager.install([door(7370), sleeper('door.service', '')]);
      runTransient('-p', 'StartLimitIntervalSec=1h', '-p', 'StartLimitBurst=2', '-p', 'KillSignal=SIGKILL', '/bin/sleep', '600');
      const { systemctl } = manager;
      manager.systemctl = async (args, options) => {
        const stdout = await systemctl.call(manager, args, options);
        if (args[0] === 'stop') throw new Error('ended after the stop');
        return stdout;
      };
      await assert.rejects(manager.install([door(7371)]), /ended after the stop/);
      manager.systemctl = systemctl;
      const gone = new Service(manager, 'gone.service');
      await gone.start();
      await gone.stop();
      await gone.start();
      await gone.stop();

      for (const call of ['the install', 'the same install again']) {
        await assert.rejects(manager.install([door(7371)]), (error) => error instanceof ProgramFailedError && error.exitCode === 1, call);
        const { ActiveState, LoadState } = await factsOf('gone.service');
        assert.deepEqual([LoadState, ActiveState], ['loaded', 'failed'], call);
        assert.equal(await stateOf('door.socket'), 'active disabled', call);
      }
    `,
  },
  {
    behavior:
      'install() starts the others when a transient unit goes just before their start, and rejects after one run of a unit of the call that fails',
    module: `
      ${TRANSIENT}
      const { systemctl } = manager;
      const forget = (run) => run(['reset-failed', '--', 'gone.service']);
      const once = await failedOnce(door(7330), sleeper('door.service', ''));
      await putOutside('own.service');
      await runFailing();
      let listed;
      beforeStart(async (run) => {
        listed = await readFile(kept + '/start-list', 'utf8');
        await forget(run);
      });

      await assert.doesNotReject(manager.install([door(7331)]), 'the install');

      assert.deepEqual(listed.split('\\n').toSorted(), ['door.socket gone.service', 'door.socket own.service']);
      assert.equal((await factsOf('gone.service')).LoadState, 'not-found');
      assert.equal(await stateOf('own.service'), 'active static');
      assert.equal(await stateOf('door.socket'), 'active enabled');
      assert.deepEqual(await readdir(kept), ['lock']);

      manager.systemctl = systemctl;
      await rm(scratch + '/trapped');
      await runFailing();
      const before = await runs('once.service');
      beforeStart(forget);
      await assert.rejects(manager.install([door(7332), once]), (error) => error instanceof ProgramFailedError && error.exitCode === 1);
      assert.equal(await runs('once.service'), before + 1);
    `,
  },
  {
    behavior:
      'install() rejects when a unit of the call goes just before its start',
    module: `
      ${TRANSIENT}
      const down = sleeper('down.service');
      await manager.install([door(7340), sleeper('door.service', ''), down]);
      await putOutside('own.service');
      await new Service(manager, 'down.service').stop();
      beforeStart(async (run) => {
        await rm(folder + '/down.service');
        await run(['daemon-reload']);
      });

      await assert.rejects(manager.install([door(7341), down]), (error) => error instanceof ProgramFailedError && error.exitCode === 5);

      assert.equal(await stateOf('door.socket'), 'active disabled');
    `,
  },
  {
    runs: [{ distribution: UBUNTU, login: ROOT }],
    behavior:
      'install() of unchanged files starts a socket and its service that are down, in whatever order the caller gives the files',
    module: `
      ${TRANSIENT}
      const free = 'StartLimitIntervalSec=0\\n';
      const service = withUnit('door.service', free);
      // systemd 259 refuses the socket only when its service is active already. These come between the two, so it is.
      const between = Array.from({ length: 6 }, (_, index) => withUnit('between' + index + '.service', free));
      const shapes = {
        'its service': [door(7450), ...between, service],
        'one that requires its service': [door(7450), withUnit('door.service', free, ''), ...between, withUnit('c.service', free + DOOR)],
        'a service of another name': [file('door.socket', door(7450).text + '\\n[Socket]\\nService=other.service'), ...between, withUnit('other.service', free)],
        'its service, which alone starts the Requisite= unit of the socket': [file('door.socket', '[Unit]\\nRequisite=b.service\\n' + door(7450).text), ...between, withUnit('door.service', free + 'Requires=b.service'), withUnit('b.service', free, '')],
      };
      for (const [shape, files] of Object.entries(shapes))
        for (const order of [files, files.toReversed()]) {
          const names = order.map(({ name }) => name);
          const label = shape + ': ' + names.join(' ');
          await manager.install(order);
          await manager.systemctl(['stop', '--', ...names]);

          await assert.doesNotReject(manager.install(order), label);

          for (const { name, text } of order) assert.equal(await stateOf(name), text.includes('[Install]') ? 'active enabled' : 'active static', label + ', ' + name);
          assert.deepEqual(await readdir(kept), ['lock'], label);
          await manager.uninstall(names);
        }
    `,
  },
]);

void test.each(BEHAVIORS.cases(), (behavior) =>
  test(behavior.title, (t) => behavior.prove(t.signal)),
);
