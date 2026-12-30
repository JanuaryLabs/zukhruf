import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import { repository } from './testing/pre-commit-repository.ts';

test("a repo's own step stops the commit with its reason when it fails, a step that skips lets the next steps run, and no step runs after a failed one", async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('git-hooks-');
  const repo = await repository(
    folder.path,
    `import { type Commit, Step, preCommit } from '@zukhruf/git-hooks';
class Nothing extends Step<Commit> {
  readonly name = 'nothing';
  async run() {
    return this.skip('nothing to check here');
  }
}
class Refuse extends Step<Commit> {
  readonly name = 'refuse';
  async run() {
    return this.fail('this repo takes no commit today');
  }
}
class After extends Step<Commit> {
  readonly name = 'after';
  async run() {
    return this.pass('ran after the failed step');
  }
}
await preCommit([new Nothing(), new Refuse(), new After()]);
`,
  );
  await repo.write('a.txt', 'a\n');
  await repo.git('add', 'a.txt');

  // Act
  const result = await repo.commit('refused');

  // Assert
  assert.notEqual(result.code, 0, 'The repo step fails');
  assert.match(
    result.stderr,
    /nothing to check here/,
    'The skipped step must say why, and the next step must run',
  );
  assert.match(
    result.stderr,
    /this repo takes no commit today/,
    'The hook must give the reason of the failed step',
  );
  assert.doesNotMatch(
    result.stderr,
    /ran after the failed step/,
    'No step may run after the failed step',
  );
  assert.equal(
    await repo.git('rev-list', '--all', '--count'),
    '0\n',
    'No commit may exist',
  );
});
