import { test } from '@zukhruf/parameterized-test';

import { type HandleRow, proveOnMachine } from './testing/handle-rows.ts';
import { RUNNER_MANAGER } from './testing/machine.ts';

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
];

void test.each(OUTCOMES, ({ outcome, running, files, module }) =>
  test(outcome, (t) =>
    proveOnMachine({ running, files, module: IMPORTS + module }, t.signal),
  ),
);
