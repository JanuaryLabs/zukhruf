import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { Presence, PresenceGroup, TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { repository } from '../testing/pre-push-repository.ts';

// A step that opens the snapshot of the pushed commit with packages.
const linked = `import { type Push, Step, prePush } from '@zukhruf/git-hooks';
class Linked extends Step<Push> {
  readonly name = 'linked';
  async run(push: Push) {
    const [update] = push.updates;
    if (update === undefined || update.kind === 'delete') return this.fail('no head');
    await push.snapshot(update.head, { packages: true });
    return this.pass('linked');
  }
}
await prePush([new Linked()]);
`;

// A repo with a commit whose lockfile names no package, and with no
// node_modules, so a push installs the lockfile and prunes the installs.
async function driftingRepository(top: string) {
  const repo = await repository(top, linked);
  const run = await new Command(
    'npm',
    ['install', '--package-lock-only', '--offline', '--no-audit', '--no-fund'],
    { env: repo.environment, clock: globalThis, cwd: repo.root },
  ).run();
  if (run.exitCode !== 0) throw new ExitError('npm', run);
  await repo.commit('one');
  return { ...repo, installs: join(repo.root, '.git/git-hooks/installs') };
}

// A lease that a hook leaves when it is killed: its file, with a free lock.
// No operation of the hook stops there, so the test makes it.
function leaveLease(path: string) {
  using lease = Presence.tryOpen(path);
  assert.ok(lease);
}

test('a push deletes the leases that dead hooks left on an install that it keeps, and keeps the lease of a hook that runs', async () => {
  // Arrange: an install with no marker is one that the prune deletes, unless
  // a hook that runs leases it.
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await driftingRepository(folder.path);
  const leases = join(repo.installs, 'leased', 'leases');
  await using _running = await new PresenceGroup(leases).join('running', {
    clock: globalThis,
  });
  leaveLease(join(leases, 'killed.presence'));

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await readdir(leases), ['running.presence']);
});

test('a push keeps an install that a running hook of the release before leases with a .lock file, and deletes one whose .lock lease ended', async () => {
  // Arrange: neither install has a marker, so only a lease keeps it.
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await driftingRepository(folder.path);
  const running = join(repo.installs, 'running', 'leases');
  const killed = join(repo.installs, 'killed', 'leases');
  await mkdir(running, { recursive: true });
  await mkdir(killed, { recursive: true });
  using lease = Presence.tryOpen(join(running, 'a.lock'));
  assert.ok(lease);
  leaveLease(join(killed, 'b.lock'));

  // Act
  const result = await repo.push('--quiet', 'origin', 'main');

  // Assert
  assert.equal(result.code, 0, result.stderr);
  assert.ok(existsSync(running), 'The leased install must stay');
  assert.ok(!existsSync(join(repo.installs, 'killed')));
});
